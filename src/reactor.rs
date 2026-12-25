// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::VecDeque,
    future::poll_fn,
    hint::cold_path,
    io,
    pin::Pin,
    sync::{Arc, atomic::Ordering},
    task::{Context, Poll, Waker},
    time::Duration,
};

use napi::{Status, threadsafe_function::ThreadsafeFunctionCallMode};
use serialport::{ClearBuffer, SerialPort};
use tokio::sync::{Semaphore, SemaphorePermit, mpsc};

use crate::{
    Callback, CallbackEvent, Command, Control, NativeEvent, NativeOptions, Operation,
    platform::SerialStream,
    settings,
    transfer::{Transfer, TransferPoller},
};

// Bound immediately-ready follow-up work before servicing the command queue again.
const READ_BURST_LIMIT: usize = 16;
const READ_BURST_THRESHOLD: usize = 1024;
const DUPLEX_READ_CAPACITY: usize = 8 * 1024;

struct ReadWindow {
    bytes: usize,
    slots: usize,
    size: usize,
}

fn size_after_partial_read(length: usize) -> usize {
    // Leave room for one more byte so repeated small power-of-two replies
    // don't look full every other time. Larger reads already start a burst.
    let spare = usize::from(length < READ_BURST_THRESHOLD);
    (length + spare)
        .next_power_of_two()
        .clamp(64, crate::CHUNK_SIZE)
}

enum PendingDrain<'a> {
    Queue(Pin<Box<dyn Future<Output = io::Result<SemaphorePermit<'a>>> + Send + 'a>>),
    Driver(tokio::task::JoinHandle<io::Result<()>>, SemaphorePermit<'a>),
}

async fn drain_ready<'a>(
    control: &Control,
    slots: &'a Semaphore,
) -> io::Result<SemaphorePermit<'a>> {
    if with_port(control, |port| crate::platform::output_pending(port))? {
        let tick = Duration::from_millis(1);
        let timer = tokio::time::sleep(tick);
        tokio::pin!(timer);
        loop {
            timer.as_mut().await;
            if !with_port(control, |port| crate::platform::output_pending(port))? {
                break;
            }
            timer.as_mut().reset(tokio::time::Instant::now() + tick);
        }
    }
    slots.acquire().await.map_err(io::Error::other)
}

impl PendingDrain<'_> {
    async fn wait(&mut self, control: &Control, id: u32) -> io::Result<NativeEvent> {
        if let Self::Queue(ready) = self {
            let permit = ready.await?;
            let task = match with_port(control, |port| port.start_drain()) {
                Ok(task) => task,
                Err(error) => return Ok(NativeEvent::error(id, error)),
            };
            // Keep the task across select! polls and retain the permit until the driver returns.
            *self = Self::Driver(task, permit);
        }
        let Self::Driver(task, _permit) = self else {
            unreachable!()
        };
        Ok(
            match task
                .await
                .unwrap_or_else(|error| Err(io::Error::other(error)))
            {
                Ok(()) => NativeEvent::new(id, "ok"),
                Err(error) => NativeEvent::error(id, error),
            },
        )
    }
}

fn send(callback: &Callback, event: NativeEvent) -> bool {
    // At most 64 requests and 32 read-ahead events share the 128-entry queue.
    // Callback closure during environment teardown is an ordinary lifecycle path.
    callback.call(
        Ok(CallbackEvent::Event(event)),
        ThreadsafeFunctionCallMode::NonBlocking,
    ) == Status::Ok
}

struct Completion {
    control: Arc<Control>,
    callback: Callback,
    result: Option<io::Result<()>>,
}

impl Drop for Completion {
    fn drop(&mut self) {
        self.control.stop.store(true, Ordering::Release);
        // Release the descriptor even if the worker unwinds before normal completion.
        let session = std::mem::take(&mut *self.control.session.lock().unwrap_or_else(|error| {
            cold_path();
            error.into_inner()
        }));
        // Closing a descriptor may enter the driver; do it after releasing the mutex.
        drop(session.port);
        let (id, result) = match session.failed_write {
            Some((id, error)) => (id, Some(Err(error))),
            None => (0, self.result.take()),
        };
        let closed = NativeEvent::new(id, "close");
        let closed = match result {
            Some(Ok(())) => closed,
            Some(Err(error)) => closed.with_error(error),
            None => {
                cold_path();
                closed.with_error(io::Error::other("Serial worker stopped unexpectedly"))
            }
        };
        send(&self.callback, closed);
    }
}

async fn open_port<T: Send + 'static>(
    control: &Arc<Control>,
    slots: &Semaphore,
    open: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<Option<T>> {
    let _slot = tokio::select! {
        biased;
        _ = control.changed.notified() => return Ok(None),
        permit = slots.acquire() => permit.map_err(io::Error::other)?,
    };
    let control = Arc::clone(control);
    tokio::task::spawn_blocking(move || {
        // Closing can race the handoff to the blocking thread.
        if control.stop.load(Ordering::Acquire) {
            return Ok(None);
        }
        open().map(Some)
    })
    .await
    .map_err(io::Error::other)?
}

pub(crate) async fn run(
    options: NativeOptions,
    receiver: mpsc::Receiver<Command>,
    control: Arc<Control>,
    callback: Callback,
    worker: Arc<crate::workers::Worker>,
) {
    let mut completion = Completion {
        control,
        callback,
        result: None,
    };
    let control = &completion.control;
    let callback = &completion.callback;
    let opened = open_port(control, &worker.opens, move || settings::open(&options)).await;
    let result = match opened {
        Ok(Some(port)) => {
            control
                .session
                .lock()
                .unwrap_or_else(|error| {
                    cold_path();
                    error.into_inner()
                })
                .port = Some(port);
            if control.stop.load(Ordering::Acquire) || !send(callback, NativeEvent::new(0, "open"))
            {
                Ok(())
            } else {
                let mut drain = None;
                let result =
                    run_open(receiver, control, callback, &worker.drains, &mut drain).await;
                if let Some(PendingDrain::Driver(task, _permit)) = drain {
                    // Cancel queued work. A running drain must release its handle before close.
                    task.abort();
                    let _ = task.await;
                }
                result
            }
        }
        Ok(None) => Ok(()),
        Err(error) => {
            cold_path();
            Err(error)
        }
    };
    completion.result = Some(result);
}

async fn run_open<'a>(
    mut receiver: mpsc::Receiver<Command>,
    control: &'a Control,
    callback: &Callback,
    slots: &'a Semaphore,
    drain: &mut Option<PendingDrain<'a>>,
) -> io::Result<()> {
    let mut commands = VecDeque::<Command>::new();
    let mut read = None::<(u32, usize)>;
    let mut streaming = false;
    let mut window = ReadWindow {
        bytes: 0,
        slots: 0,
        size: 1024,
    };
    let mut written = 0;
    let mut read_buffer = Vec::new();
    let mut transfers = TransferPoller::default();
    loop {
        if control.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        while let Some(command) = commands.front() {
            if control.stop.load(Ordering::Acquire) {
                return Ok(());
            }
            let event = match &command.operation {
                Operation::Write { data, offset } => {
                    if offset + written < data.len() {
                        break;
                    }
                    written = 0;
                    NativeEvent::new(command.id, "ok")
                }
                Operation::Drain => {
                    if drain.is_none() {
                        *drain = Some(PendingDrain::Queue(Box::pin(drain_ready(control, slots))));
                    }
                    break;
                }
                _ => with_port(control, |port| operation(port, command))
                    .unwrap_or_else(|error| NativeEvent::error(command.id, error)),
            };
            if !finish_command(&mut commands, control, callback, event) {
                return Ok(());
            }
        }

        let write = commands
            .front()
            .and_then(|command| match &command.operation {
                Operation::Write { data, offset } => Some(&data[offset + written..]),
                _ => None,
            });
        let read_capacity = read.map(|(_, length)| length).or_else(|| {
            (window.bytes > 0 && window.slots > 0).then_some(window.bytes.min(window.size))
        });
        if let Some(length) = read_capacity
            && read_buffer.len() < length
        {
            read_buffer.resize(length, 0);
        }
        tokio::select! {
            biased;
            _ = control.changed.notified() => {},
            event = async { drain.as_mut().unwrap().wait(control, commands[0].id).await }, if drain.is_some() => {
                *drain = None;
                if !finish_command(&mut commands, control, callback, event?) {
                    return Ok(());
                }
            },
            // Admission bounds ordered commands; never gate read-credit delivery
            // behind a blocked write and a full command backlog.
            command = receiver.recv() => {
                match command {
                    Some(Command {id, operation: Operation::Read(length)}) => {
                        if read.is_some() || streaming {
                            if !send(callback, NativeEvent::error(id, io::Error::new(io::ErrorKind::ResourceBusy, "Read already pending"))) {
                                return Ok(());
                            }
                        } else {
                            read = Some((id, length));
                        }
                    }
                    Some(Command {operation: Operation::ReadCredit {bytes, slots}, ..}) => {
                        window.bytes += bytes;
                        window.slots += slots;
                        if read.is_some() || window.bytes > crate::CHUNK_SIZE || window.slots > crate::READ_SLOTS {
                            cold_path();
                            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid read credit"));
                        }
                        streaming = true;
                    }
                    Some(command) => { commands.push_back(command); },
                    None => return Ok(()),
                }
            },
            ready = poll_fn(|cx| with_port(control, |port| {
                Ok(transfers.poll(port, cx, read_capacity.map(|length| &mut read_buffer[..length]), write))
            }).unwrap_or_else(|error| Poll::Ready(Err(error)))), if read_capacity.is_some() || write.is_some() => {
                let (is_read, length) = match ready? {
                    Transfer::Read(length) => (true, length),
                    Transfer::Write(length) => (false, length),
                };
                if length == 0 {
                    cold_path();
                    return Err(io::Error::new(io::ErrorKind::BrokenPipe, "Serial device disconnected"));
                }
                if is_read {
                    let sent = if streaming {
                        let filled = Some(length) == read_capacity;
                        window.size = if filled { (window.size * 2).min(crate::CHUNK_SIZE) }
                            else { size_after_partial_read(length) };
                        window.bytes -= length;
                        window.slots -= 1;
                        // Keep small writes on the single-read path. Count the whole
                        // queued write so its final partial transfer gets the same treatment.
                        if write.is_some_and(|tail| written + tail.len() >= DUPLEX_READ_CAPACITY) {
                            send_duplex_read(control, callback, &mut read_buffer, length, &mut window)?
                        } else if write.is_some() || (!filled && length < READ_BURST_THRESHOLD)
                            || control.pending_ops.load(Ordering::Acquire) != 0 {
                            send_read(callback, &mut read_buffer, length)
                        } else {
                            send_ready_reads(control, callback, &mut read_buffer, length, &mut window)?
                        }
                    } else {
                        let (id, _) = read.take().ok_or_else(|| {
                            cold_path();
                            io::Error::other("Unexpected read completion")
                        })?;
                        let mut event = NativeEvent::new(id, "read");
                        event.data = Some(crate::read_payload(&mut read_buffer, length).into());
                        send(callback, event)
                    };
                    if !sent { return Ok(()); }
                } else { written += length; }
            },
        }
    }
}

fn finish_command(
    commands: &mut VecDeque<Command>,
    control: &Control,
    callback: &Callback,
    event: NativeEvent,
) -> bool {
    commands.pop_front();
    // Release the completed command before JS can submit its successor.
    control.pending_ops.fetch_sub(1, Ordering::Release);
    send(callback, event)
}

fn send_read(callback: &Callback, buffer: &mut Vec<u8>, length: usize) -> bool {
    callback.call(
        Ok(CallbackEvent::read(buffer, length)),
        ThreadsafeFunctionCallMode::NonBlocking,
    ) == Status::Ok
}

// Charge successful reads to the same cooperative budget as poll_read. Only
// the main poller registers a waker. Never wait here for the next byte.
fn try_ready_read(port: &mut SerialStream, bytes: &mut [u8]) -> io::Result<Option<usize>> {
    let mut cx = Context::from_waker(Waker::noop());
    let Poll::Ready(budget) = tokio::task::coop::poll_proceed(&mut cx) else {
        return Ok(None);
    };
    match port.try_read(bytes) {
        Ok(0) => Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "Serial device disconnected",
        )),
        Ok(n) => {
            budget.made_progress();
            Ok(Some(n))
        }
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

// During a write, avoid a JS callback for every short driver read. Try only
// one immediate follow-up before giving the writer its next turn.
#[inline(never)]
fn send_duplex_read(
    control: &Control,
    callback: &Callback,
    buffer: &mut Vec<u8>,
    mut length: usize,
    window: &mut ReadWindow,
) -> io::Result<bool> {
    let limit = (length + window.bytes).min(DUPLEX_READ_CAPACITY);
    if length < READ_BURST_THRESHOLD
        || length >= limit
        || control.pending_ops.load(Ordering::Acquire) > 1
        || control.stop.load(Ordering::Acquire)
    {
        return Ok(send_read(callback, buffer, length));
    }
    if buffer.len() < limit {
        buffer.resize(limit, 0);
    }
    let more = with_port(control, |port| {
        try_ready_read(port, &mut buffer[length..limit])
    });
    if let Ok(Some(n)) = more {
        // Both reads use the same event credit.
        window.bytes -= n;
        length += n;
    }
    // Deliver the collected prefix even if the second read detected a hangup.
    let sent = send_read(callback, buffer, length);
    more.map(|_| sent)
}

// Keep burst-only storage and polling out of the latency-sensitive reactor path.
#[inline(never)]
fn send_ready_reads(
    control: &Control,
    callback: &Callback,
    read_buffer: &mut Vec<u8>,
    length: usize,
    window: &mut ReadWindow,
) -> io::Result<bool> {
    // Let JS process the first chunk while Rust collects ready followers.
    if !send_read(callback, read_buffer, length) {
        return Ok(false);
    }
    let mut first = None;
    let mut batch = Vec::new();
    // Avoid even taking the mutex when the first chunk used the remaining credit.
    if window.bytes == 0 || window.slots == 0 {
        return Ok(true);
    }
    // Distribute the remaining byte credit over the reads still allowed in this burst.
    let bytes_per_read = window
        .bytes
        .div_ceil(window.slots.min(READ_BURST_LIMIT - 1));
    let collected = with_port(control, |port| {
        // One lock covers a bounded burst. A contending inline write is queued,
        // making pending_ops nonzero and ending collection at the next iteration.
        for _ in 1..READ_BURST_LIMIT {
            if control.stop.load(Ordering::Acquire)
                || control.pending_ops.load(Ordering::Acquire) != 0
                || window.bytes == 0
                || window.slots == 0
            {
                break;
            }
            let read_capacity = window.bytes.min(window.size.max(bytes_per_read));
            if read_buffer.len() < read_capacity {
                read_buffer.resize(read_capacity, 0);
            }
            let Some(next_length) = try_ready_read(port, &mut read_buffer[..read_capacity])? else {
                break;
            };
            window.size = if next_length == read_capacity {
                (next_length * 2).clamp(64, crate::CHUNK_SIZE)
            } else {
                size_after_partial_read(next_length)
            };
            let data = crate::read_payload(read_buffer, next_length).into();
            if let Some(previous) = first.take() {
                batch.reserve_exact(READ_BURST_LIMIT - 1);
                batch.push(previous);
                batch.push(data);
            } else if batch.is_empty() {
                first = Some(data);
            } else {
                batch.push(data);
            }
            window.bytes -= next_length;
            window.slots -= 1;
        }
        Ok(())
    });
    // Release the mutex before publishing followers, even after a terminal error.
    let sent = if let Some(data) = first {
        callback.call(
            Ok(CallbackEvent::Read(data)),
            ThreadsafeFunctionCallMode::NonBlocking,
        ) == Status::Ok
    } else if !batch.is_empty() {
        callback.call(
            Ok(CallbackEvent::ReadBatch(batch)),
            ThreadsafeFunctionCallMode::NonBlocking,
        ) == Status::Ok
    } else {
        true
    };
    if !sent {
        return Ok(false);
    }
    // Deliver already-read bytes before reporting an error from a later read.
    collected.map(|()| true)
}

fn with_port<T>(
    control: &Control,
    operation: impl FnOnce(&mut SerialStream) -> io::Result<T>,
) -> io::Result<T> {
    let mut state = control.session.lock().map_err(|_| {
        cold_path();
        io::Error::other("Serial state poisoned")
    })?;
    let port = state.port.as_mut().ok_or_else(|| {
        cold_path();
        io::Error::new(io::ErrorKind::BrokenPipe, "Port is closed")
    })?;
    operation(port)
}

fn operation(port: &mut SerialStream, command: &Command) -> io::Result<NativeEvent> {
    let mut event = NativeEvent::new(command.id, "ok");
    match &command.operation {
        Operation::Update(baud_rate) => crate::platform::set_baud_rate(port, *baud_rate)?,
        Operation::GetBaudRate => event.baud_rate = Some(crate::platform::baud_rate(port)?),
        Operation::Set(options) => {
            #[cfg(not(target_os = "linux"))]
            if options.low_latency == Some(true) {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "lowLatency requires Linux",
                ));
            }
            port.set_signals(options)?;
            #[cfg(target_os = "linux")]
            if let Some(enabled) = options.low_latency {
                crate::platform::linux::set_low_latency(port, enabled)?;
            }
        }
        Operation::Get => {
            let (cts, dsr, dcd) = port.modem_status()?;
            event.cts = Some(cts);
            event.dsr = Some(dsr);
            event.dcd = Some(dcd);
            #[cfg(target_os = "linux")]
            {
                event.low_latency = Some(crate::platform::linux::low_latency(port));
            }
        }
        Operation::Flush => port.control().clear(ClearBuffer::All)?,
        _ => {
            cold_path();
            return Err(io::Error::other("Unexpected transfer in control queue"));
        }
    }
    Ok(event)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_short_replies_fit_without_filling_the_next_read() {
        assert_eq!(size_after_partial_read(1), 64);
        for size in [64, 128, 256, 512] {
            assert_eq!(size_after_partial_read(size - 1), size);
            assert_eq!(size_after_partial_read(size), size * 2);
            assert_eq!(size_after_partial_read(size + 1), size * 2);
        }
        assert_eq!(size_after_partial_read(1024), 1024);
        assert_eq!(size_after_partial_read(4096), 4096);
        let maximum = crate::CHUNK_SIZE;
        assert_eq!(size_after_partial_read(maximum - 1), maximum);
    }

    #[tokio::test]
    async fn canceled_open_leaves_the_queue_without_touching_the_device() {
        let control = Arc::new(Control::default());
        let slots = Semaphore::new(0);
        let mut open = std::pin::pin!(open_port(&control, &slots, || -> io::Result<()> {
            panic!("canceled open reached the driver")
        }));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(open.as_mut().poll(&mut cx).is_pending());
        control.stop();
        assert!(matches!(open.as_mut().poll(&mut cx), Poll::Ready(Ok(None))));
    }
}
