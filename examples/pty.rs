// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

#[cfg(unix)]
use mio_serial::{SerialPort, SerialStream};
#[cfg(unix)]
use std::io::{self, BufRead, Read, Write};
#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
fn transfer(
    length: usize,
    stalled: io::ErrorKind,
    mut attempt: impl FnMut(usize) -> io::Result<usize>,
) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut offset = 0;
    while offset < length {
        match attempt(offset) {
            Ok(0) => return Err(stalled.into()),
            Ok(count) => offset += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(error) => return Err(error),
        }
        if offset < length && Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("PTY transferred {offset} of {length} bytes"),
            ));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (mut master, mut slave) = SerialStream::pair()?;
    slave.set_exclusive(false)?;
    let path = slave.name().ok_or("Unnamed pseudo-terminal")?;
    drop(slave);
    println!("{path}");
    io::stdout().flush()?;
    for line in io::stdin().lock().lines() {
        let line = line?;
        let (op, value) = line.split_once(' ').unwrap_or((&line, ""));
        match op {
            "write" => {
                if !value.is_ascii() || !value.len().is_multiple_of(2) {
                    return Err("Invalid hexadecimal data".into());
                }
                let bytes: Result<Vec<_>, _> = (0..value.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&value[i..i + 2], 16))
                    .collect();
                let bytes = bytes?;
                transfer(bytes.len(), io::ErrorKind::WriteZero, |offset| {
                    master.write(&bytes[offset..])
                })?;
                println!("ok");
            }
            "read" => {
                let mut bytes = vec![0; value.parse::<usize>()?];
                transfer(bytes.len(), io::ErrorKind::UnexpectedEof, |offset| {
                    master.read(&mut bytes[offset..])
                })?;
                const HEX: &[u8; 16] = b"0123456789abcdef";
                let mut line = Vec::with_capacity(bytes.len() * 2 + 1);
                for byte in bytes {
                    line.push(HEX[usize::from(byte >> 4)]);
                    line.push(HEX[usize::from(byte & 15)]);
                }
                line.push(b'\n');
                io::stdout().write_all(&line)?;
            }
            "hangup" => break,
            _ => return Err("Unknown command".into()),
        }
        io::stdout().flush()?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn main() {
    eprintln!("Pseudo-terminal tests require Unix");
    std::process::exit(1);
}
