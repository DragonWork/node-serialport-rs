// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

#![deny(unsafe_code)]

mod command;
mod error;
#[allow(unsafe_code)]
mod platform;
mod reactor;
mod settings;
mod transfer;
mod workers;

use command::{Command, Operation};

use std::{
    borrow::Cow,
    collections::{HashMap, hash_map::Entry},
    io,
};

use std::sync::{
    Arc, LazyLock, Mutex, Weak,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use napi::{
    Env, Error, Result, Status, Task,
    bindgen_prelude::{Array, AsyncTask, Buffer, BufferSlice, Either3, Function},
    threadsafe_function::ThreadsafeFunction,
};
use napi_derive::napi;
use tokio::sync::{Notify, mpsc};

pub(crate) const CHUNK_SIZE: usize = 64 * 1024;
pub(crate) const READ_SLOTS: usize = 32;
pub(crate) const MAX_PENDING_OPS: usize = 64;
// On 64-bit targets, 96 inline bytes still fit inside the control-event layout.
// Keep the existing size on 32-bit targets, where pointer-bearing events are smaller.
const INLINE_READ_CAPACITY: usize = if usize::BITS == 64 { 96 } else { 64 };
pub(crate) type CallbackValue = Either3<Buffer, Vec<Buffer>, NativeEvent>;
pub(crate) type Callback =
    ThreadsafeFunction<CallbackEvent, (), CallbackValue, Status, true, false, 128>;

pub(crate) enum CallbackEvent {
    InlineRead {
        bytes: [u8; INLINE_READ_CAPACITY],
        len: usize,
    },
    Read(Buffer),
    ReadBatch(Vec<Buffer>),
    Event(NativeEvent),
}

impl CallbackEvent {
    pub fn read(buffer: &mut Vec<u8>, len: usize) -> Self {
        if len > INLINE_READ_CAPACITY {
            return Self::Read(read_payload(buffer, len).into());
        }
        let mut bytes = [0; INLINE_READ_CAPACITY];
        bytes[..len].copy_from_slice(&buffer[..len]);
        // Retain initialized storage as well as capacity. The next read can
        // overwrite it without zero-filling the same allocation again.
        Self::InlineRead { bytes, len }
    }
}

fn read_payload(buffer: &mut Vec<u8>, length: usize) -> Vec<u8> {
    // A short reply can outlive the port. Keep the spare capacity for the next read.
    if length < buffer.capacity() / 2 {
        buffer[..length].to_vec()
    } else {
        buffer.truncate(length);
        std::mem::take(buffer)
    }
}

fn pooled_read(allocator: &Function<'_, u32, Buffer>, data: &[u8]) -> Result<Buffer> {
    let mut buffer = allocator.call(data.len() as u32)?;
    (buffer.len() == data.len())
        .ok_or_else(|| Error::from_reason("Invalid read buffer allocation"))?;
    buffer.copy_from_slice(data);
    Ok(buffer)
}

#[napi(string_enum = "lowercase")]
pub enum RtsMode {
    Handshake,
    Enable,
    Toggle,
}

#[napi(object)]
pub struct NativeOptions {
    pub path: String,
    pub baud_rate: u32,
    pub data_bits: u32,
    pub stop_bits: f64,
    pub parity: String,
    pub lock: bool,
    pub rtscts: bool,
    pub rts_mode: Option<RtsMode>,
    pub dtr_on_open: Option<bool>,
    pub vmin: Option<u8>,
    pub vtime: Option<u8>,
    pub xon: bool,
    pub xoff: bool,
    pub xany: bool,
    pub hupcl: bool,
}

#[napi(object, object_to_js = false)]
pub struct NativeSetOptions {
    pub dtr: Option<bool>,
    pub rts: Option<bool>,
    pub brk: Option<bool>,
    pub low_latency: Option<bool>,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct NativeEvent {
    pub id: u32,
    pub kind: &'static str,
    pub data: Option<Buffer>,
    pub message: Option<String>,
    pub code: Option<&'static str>,
    pub errno: Option<i32>,
    pub cts: Option<bool>,
    pub dsr: Option<bool>,
    pub dcd: Option<bool>,
    pub low_latency: Option<bool>,
    pub baud_rate: Option<u32>,
}

impl NativeEvent {
    pub(crate) fn new(id: u32, kind: &'static str) -> Self {
        Self {
            id,
            kind,
            ..Self::default()
        }
    }
    pub(crate) fn error(id: u32, error: std::io::Error) -> Self {
        Self::new(id, "error").with_error(error)
    }

    pub(crate) fn with_error(mut self, error: std::io::Error) -> Self {
        let details = error::ErrorDetails::from(error);
        self.code = Some(details.code);
        self.errno = details.errno;
        self.message = Some(details.message);
        self
    }
}

#[derive(Default)]
struct Session {
    port: Option<platform::SerialStream>,
    failed_write: Option<(u32, io::Error)>,
}

#[derive(Default)]
pub(crate) struct Control {
    stop: AtomicBool,
    changed: Notify,
    pending_ops: AtomicUsize,
    session: Mutex<Session>,
}

impl Control {
    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.changed.notify_one();
    }
}

type Registry = Arc<Mutex<Vec<Weak<Control>>>>;
static ENVIRONMENTS: LazyLock<Mutex<HashMap<usize, Registry>>> = LazyLock::new(Default::default);

fn register_cleanup(env: Env, control: &Arc<Control>) -> Result<()> {
    let key = env.raw() as usize;
    let mut environments = ENVIRONMENTS
        .lock()
        .map_err(|_| Error::from_reason("Session registry poisoned"))?;
    let registry = match environments.entry(key) {
        Entry::Occupied(entry) => entry.into_mut(),
        Entry::Vacant(entry) => {
            let registry: Registry = Arc::default();
            env.add_env_cleanup_hook(Arc::clone(&registry), move |registry| {
                if let Ok(sessions) = registry.lock() {
                    for session in sessions.iter().filter_map(Weak::upgrade) {
                        session.stop();
                    }
                }
                if let Ok(mut environments) = ENVIRONMENTS.lock() {
                    environments.remove(&key);
                }
            })?;
            entry.insert(registry)
        }
    };
    let mut sessions = registry
        .lock()
        .map_err(|_| Error::from_reason("Session registry poisoned"))?;
    sessions.retain(|session| session.strong_count() != 0);
    sessions.push(Arc::downgrade(control));
    Ok(())
}

#[napi]
pub struct NativePort {
    control: Arc<Control>,
    sender: mpsc::Sender<Command>,
}

#[napi]
impl NativePort {
    #[napi(constructor)]
    pub fn new(
        env: Env,
        options: NativeOptions,
        callback: Function<'_, CallbackValue, ()>,
        allocator: Function<'_, u32, Buffer>,
    ) -> Result<Self> {
        let allocator = allocator.create_ref()?;
        let callback = callback
            .build_threadsafe_function::<CallbackEvent>()
            .callee_handled::<true>()
            .max_queue_size::<128>()
            .build_callback(move |ctx| match ctx.value {
                // Copy on the JS thread; no JS-owned memory crosses into the I/O worker.
                CallbackEvent::InlineRead { bytes, len } => {
                    pooled_read(&allocator.borrow_back(&ctx.env)?, &bytes[..len]).map(Either3::A)
                }
                CallbackEvent::Read(data) if data.len() <= 1024 => {
                    pooled_read(&allocator.borrow_back(&ctx.env)?, &data).map(Either3::A)
                }
                CallbackEvent::Read(data) => Ok(Either3::A(data)),
                CallbackEvent::ReadBatch(mut buffers) => {
                    let mut borrowed_allocator = None;
                    for data in &mut buffers {
                        if data.len() <= 1024 {
                            let allocate = match &mut borrowed_allocator {
                                Some(allocate) => allocate,
                                None => borrowed_allocator.insert(allocator.borrow_back(&ctx.env)?),
                            };
                            *data = pooled_read(allocate, data)?;
                        }
                    }
                    Ok(Either3::B(buffers))
                }
                CallbackEvent::Event(event) => Ok(Either3::C(event)),
            })?;
        let control = Arc::new(Control::default());
        register_cleanup(env, &control)?;
        let (sender, receiver) = mpsc::channel(MAX_PENDING_OPS + READ_SLOTS);
        let worker_control = Arc::clone(&control);
        workers::spawn(|worker| reactor::run(options, receiver, worker_control, callback, worker))
            .map_err(|error| Error::from_reason(error.to_string()))?;
        Ok(Self { control, sender })
    }

    #[napi]
    pub fn read(&self, id: u32, length: u32) -> Result<()> {
        (length != 0 && length as usize <= CHUNK_SIZE)
            .ok_or_else(|| Error::new(Status::InvalidArg, "Invalid transfer size"))?;
        self.enqueue(Command {
            id,
            operation: Operation::Read(length as usize),
        })
    }

    #[napi]
    pub fn read_credit(&self, bytes: u32, events: u32) -> Result<()> {
        (bytes != 0
            && bytes as usize <= CHUNK_SIZE
            && events != 0
            && events as usize <= READ_SLOTS)
            .ok_or_else(|| Error::new(Status::InvalidArg, "Invalid read credit"))?;
        self.enqueue(Command {
            id: 0,
            operation: Operation::ReadCredit {
                bytes: bytes as usize,
                slots: events as usize,
            },
        })
    }

    #[napi]
    pub fn write(&self, id: u32, data: BufferSlice<'_>, allow_inline: bool) -> Result<bool> {
        (data.len() <= CHUNK_SIZE)
            .ok_or_else(|| Error::new(Status::InvalidArg, "Invalid transfer size"))?;
        self.submit_write(id, Cow::Borrowed(&data), allow_inline)
    }

    #[napi]
    pub fn set(&self, id: u32, options: NativeSetOptions) -> Result<()> {
        self.enqueue(Command {
            id,
            operation: Operation::Set(options),
        })
    }

    #[napi]
    pub fn request(&self, id: u32, op: String, value: u32) -> Result<()> {
        let operation = match op.as_str() {
            "update" => Operation::Update(value),
            // Complete modem updates use the original three-bit mask.
            "set" => Operation::Set(NativeSetOptions {
                dtr: Some(value & 1 != 0),
                rts: Some(value & 2 != 0),
                brk: Some(value & 4 != 0),
                low_latency: (value & 8 != 0).then_some(value & 16 != 0),
            }),
            "get" => Operation::Get,
            "getBaudRate" => Operation::GetBaudRate,
            "flush" => Operation::Flush,
            "drain" => Operation::Drain,
            _ => {
                return Err(Error::new(
                    Status::InvalidArg,
                    "Unknown serial control operation",
                ));
            }
        };
        self.enqueue(Command { id, operation })
    }

    #[napi]
    pub fn writev(
        &self,
        id: u32,
        buffers: Array<'_>,
        length_hint: Option<u32>,
        allow_inline: Option<bool>,
    ) -> Result<bool> {
        (!self.control.stop.load(Ordering::Acquire))
            .ok_or_else(|| Error::from_reason("Port is closed"))?;
        let capacity = length_hint.unwrap_or(0) as usize;
        (capacity <= CHUNK_SIZE && buffers.len() <= 1024)
            .ok_or_else(|| Error::new(Status::InvalidArg, "Invalid transfer size"))?;
        let mut data = Vec::with_capacity(capacity);
        for index in 0..buffers.len() {
            // Borrow one segment at a time: callers may repeat or overlap buffers.
            // No borrow survives the next JS array access or this synchronous call.
            let buffer: BufferSlice<'_> = buffers
                .get(index)?
                .ok_or_else(|| Error::new(Status::InvalidArg, "Missing write buffer"))?;
            (buffer.len() <= CHUNK_SIZE - data.len())
                .ok_or_else(|| Error::new(Status::InvalidArg, "Invalid transfer size"))?;
            data.extend_from_slice(&buffer);
        }

        // Array accessors may have closed the port. submit_write rechecks it.
        self.submit_write(id, Cow::Owned(data), allow_inline.unwrap_or(false))
    }

    #[napi]
    pub fn close(&self) {
        self.control.stop();
    }
}

impl NativePort {
    #[inline]
    fn submit_write(&self, id: u32, data: Cow<'_, [u8]>, allow_inline: bool) -> Result<bool> {
        (!self.control.stop.load(Ordering::Acquire))
            .ok_or_else(|| Error::from_reason("Port is closed"))?;
        let mut written = 0;
        if allow_inline
            && self.control.pending_ops.load(Ordering::Acquire) == 0
            && let Ok(mut state) = self.control.session.try_lock()
            && let Some(port) = state.port.as_mut()
        {
            let attempt = port.try_write(&data);
            if matches!(attempt, Ok(n) if n == data.len()) {
                return Ok(true);
            }
            match transfer::inline_write_count(data.len(), attempt) {
                Ok(count) => written = count,
                Err(error) => {
                    // The driver may report an earlier write's failure only once.
                    // Preserve it for this request before the worker closes the port.
                    state.failed_write = Some((id, error));
                    self.control.stop();
                    return Ok(false);
                }
            }
        }
        // A scalar write borrows JS memory, so snapshot only the unsent suffix.
        // Vectored data is already owned. Keep its offset instead of moving the
        // remaining bytes to the front of the allocation on the JS thread.
        let (data, offset) = match data {
            Cow::Borrowed(bytes) => (bytes[written..].to_vec(), 0),
            Cow::Owned(bytes) => (bytes, written),
        };
        self.enqueue(Command {
            id,
            operation: Operation::Write { data, offset },
        })?;
        Ok(false)
    }

    fn enqueue(&self, command: Command) -> Result<()> {
        (!self.control.stop.load(Ordering::Acquire))
            .ok_or_else(|| Error::from_reason("Port is closed"))?;
        let ordered = command.ordered();
        if ordered {
            // Bound the total backlog, including commands already received by the
            // reactor. Read credits must still be receivable when writes stall.
            let pending = self.control.pending_ops.fetch_add(1, Ordering::AcqRel);
            if pending >= MAX_PENDING_OPS {
                self.control.pending_ops.fetch_sub(1, Ordering::Release);
                return Err(Error::from_reason("Too many pending serial operations"));
            }
        }
        if let Err(error) = self.sender.try_send(command) {
            // A bounded queue can fill under load or close during teardown.
            if ordered {
                self.control.pending_ops.fetch_sub(1, Ordering::Release);
            }
            return Err(Error::from_reason(error.to_string()));
        }
        Ok(())
    }
}

impl Drop for NativePort {
    fn drop(&mut self) {
        self.control.stop();
    }
}

#[napi(object)]
#[derive(Default)]
pub struct PortInfo {
    pub path: String,
    pub manufacturer: Option<String>,
    pub serial_number: Option<String>,
    pub vendor_id: Option<String>,
    pub product_id: Option<String>,
    pub pnp_id: Option<String>,
    pub location_id: Option<String>,
    pub friendly_name: Option<String>,
}

pub struct ListTask;

impl Task for ListTask {
    type Output = Vec<PortInfo>;
    type JsValue = Vec<PortInfo>;
    fn compute(&mut self) -> Result<Self::Output> {
        let ports = std::panic::catch_unwind(serialport::available_ports)
            .map_err(|_| Error::from_reason("Serial port enumeration failed"))?
            .map_err(|error| Error::from_reason(error.to_string()))?;
        let pnp_ids = crate::platform::port_ids();
        let mut result = Vec::with_capacity(ports.len());
        for port in ports {
            let pnp_id = pnp_ids.get(std::path::Path::new(&port.port_name)).cloned();
            let mut info = PortInfo {
                path: port.port_name,
                pnp_id,
                ..Default::default()
            };
            if let serialport::SerialPortType::UsbPort(usb) = port.port_type {
                #[cfg(target_os = "macos")]
                {
                    info.location_id = usb
                        .location
                        .as_ref()
                        .and_then(crate::platform::macos_list::location_id);
                }
                info.manufacturer = usb.manufacturer;
                info.serial_number = usb.serial_number;
                info.vendor_id = Some(format!("{:04x}", usb.vid));
                info.product_id = Some(format!("{:04x}", usb.pid));
                #[cfg(windows)]
                {
                    info.friendly_name = usb.product;
                }
            }
            result.push(info);
        }
        #[cfg(windows)]
        crate::platform::windows_list::enrich(&mut result);
        result.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(result)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_ports() -> AsyncTask<ListTask> {
    AsyncTask::new(ListTask)
}

#[cfg(test)]
#[test]
fn short_read_payloads_release_spare_capacity_and_full_reads_transfer_ownership() {
    let mut scratch = vec![0xa5; CHUNK_SIZE];
    let original = scratch.as_ptr();
    let short = read_payload(&mut scratch, 128);
    assert_eq!(scratch.as_ptr(), original);
    scratch.fill(0x5a);
    assert_eq!(&short[..], &[0xa5; 128]);
    let full = read_payload(&mut scratch, CHUNK_SIZE);
    assert_eq!(full.as_ptr(), original);
    assert_eq!(scratch.capacity(), 0);
}
