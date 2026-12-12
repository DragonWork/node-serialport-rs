// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const { values } = parseArgs({
  options: {
    binding: { type: 'string' },
    stream: { type: 'string' },
    label: { type: 'string', default: 'rust' },
    samples: { type: 'string', default: '10000' },
    warmup: { type: 'string', default: '2000' },
    bytes: { type: 'string', default: '32' },
    segments: { type: 'string', default: '1' },
    'idle-ms': { type: 'string', default: '3000' },
    'gap-ms': { type: 'string', default: '0' },
  },
});
const samples = integer('samples', 1, 1000000);
const warmup = integer('warmup', 0, 1000000);
const bytes = integer('bytes', 4, 65536);
const segments = integer('segments', 1, 1024);
assert(bytes % segments === 0, 'Bytes must divide into whole segments');
const idleMs = integer('idle-ms', 0, 60000);
const gapMs = integer('gap-ms', 0, 1000);
const bindingPath = resolve(values.binding || join(__dirname, '..'));
const streamPath = resolve(values.stream || join(__dirname, '..'));
const binding = require(bindingPath).autoDetect();
const { SerialPortStream } = require(streamPath);

function integer(name, min, max) {
  const value = Number(values[name]);
  assert(Number.isInteger(value) && value >= min && value <= max, `Invalid --${name}`);
  return value;
}

function distribution(values) {
  values.sort((a, b) => a - b);
  const percentile = p => values[Math.max(0, Math.ceil(values.length * p) - 1)];
  return Object.fromEntries(
    Object.entries({
      median: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: values[values.length - 1],
    }).map(([key, value]) => [key, +value.toFixed(2)]),
  );
}

function call(port, method) {
  return new Promise((resolve, reject) => port[method](error => (error ? reject(error) : resolve())));
}

async function main() {
  const child = spawn(join(__dirname, '../target/release/examples/echo'), { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let helperError = '';
  let pending;
  let failure;
  let closing = false;
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
    pending?.finishWrite();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code, signal) => {
    if (!closing) fail(new Error(`Echo helper exited (${signal ?? code}): ${helperError}`));
  });
  child.stderr.on('data', data => {
    helperError = (helperError + data).slice(-8192);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let port;
  const timeout = setTimeout(() => {
    fail(new Error(`Echo stalled after ${pending?.offset ?? 0} of ${bytes} bytes`));
    child.kill();
  }, 30000).unref();
  try {
    const first = await lines.next();
    if (failure) throw failure;
    assert(!first.done, `Echo helper failed: ${helperError}`);
    port = new SerialPortStream({
      path: first.value,
      baudRate: 115200,
      autoOpen: false,
      binding,
    });
    port.on('error', fail);
    port.on('close', () => {
      if (!closing) fail(new Error('Port closed during benchmark'));
    });
    const payload = Buffer.allocUnsafe(bytes);
    for (let i = 0; i < bytes; i++) payload[i] = i & 255;
    const parts = Array.from({ length: segments }, (_, i) =>
      payload.subarray((i * bytes) / segments, ((i + 1) * bytes) / segments),
    );
    port.on('data', data => {
      const receivedAt = process.hrtime.bigint();
      if (!pending) return fail(new Error('Unexpected serial data'));
      const end = pending.offset + data.length;
      if (end > bytes || !data.equals(payload.subarray(pending.offset, end)))
        return fail(new Error('Corrupted or duplicated echo'));
      pending.offset = end;
      if (end === bytes) pending.resolve(receivedAt);
    });
    await call(port, 'open');
    child.stdin.write('start\n');
    assert.equal((await lines.next()).value, 'ready');

    const eventUs = [];
    const promiseUs = [];
    const writeUs = [];
    let cpuStart;
    let started;
    for (let i = 0; i < warmup + samples; i++) {
      if (i === warmup) {
        cpuStart = process.cpuUsage();
        started = process.hrtime.bigint();
      }
      // Optional gaps are outside the measured round trip; no heartbeat timer runs during I/O.
      if (gapMs && i >= warmup) await delay(gapMs);
      if (failure) throw failure;
      timeout.refresh();
      payload.writeUInt32LE(i, 0);
      const { promise: response, resolve, reject } = Promise.withResolvers();
      const { promise: written, resolve: finishWrite } = Promise.withResolvers();
      pending = { offset: 0, resolve, reject, finishWrite };
      // The write callback can fail before the echo or arrive after it.
      const onWrite = error => (error ? fail(error) : finishWrite(process.hrtime.bigint()));
      const sentAt = process.hrtime.bigint();
      if (segments === 1) port.write(payload, onWrite);
      else {
        port.cork();
        for (let part = 0; part < parts.length; part++) {
          port.write(parts[part], part === parts.length - 1 ? onWrite : undefined);
        }
        port.uncork();
      }
      const receivedAt = await response;
      const continuedAt = process.hrtime.bigint();
      const writtenAt = await written;
      pending = undefined;
      if (failure) throw failure;
      if (i >= warmup) {
        eventUs.push(Number(receivedAt - sentAt) / 1000);
        promiseUs.push(Number(continuedAt - sentAt) / 1000);
        writeUs.push(Number(writtenAt - sentAt) / 1000);
      }
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const activeCpu = process.cpuUsage(cpuStart);
    const activeCpuUs = activeCpu.user + activeCpu.system;
    await call(port, 'drain');
    clearTimeout(timeout);
    // Include a pending read after traffic, where stale readiness can cause a busy loop.
    const idleStart = process.hrtime.bigint();
    const idleCpuStart = process.cpuUsage();
    if (idleMs) await delay(idleMs);
    if (failure) throw failure;
    const idleElapsedMs = Number(process.hrtime.bigint() - idleStart) / 1e6;
    const idleCpu = process.cpuUsage(idleCpuStart);
    const idleCpuMs = (idleCpu.user + idleCpu.system) / 1000;
    const memory = process.memoryUsage();
    const native = process.report
      .getReport()
      .sharedObjects.filter(path => path.endsWith('.node'))
      .map(path => ({
        path,
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      }));
    const packageVersion = path => {
      const { name, version } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
      return { name, version };
    };
    console.log(
      JSON.stringify({
        label: values.label,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        binding: packageVersion(bindingPath),
        stream: packageVersion(streamPath),
        native,
        samples,
        warmup,
        bytes,
        segments,
        gapMs,
        eventUs: distribution(eventUs),
        promiseUs: distribution(promiseUs),
        writeUs: distribution(writeUs),
        elapsedMs: +elapsedMs.toFixed(2),
        cpuUsPerRoundTrip: +(activeCpuUs / samples).toFixed(2),
        cpuPercent: +(activeCpuUs / elapsedMs / 10).toFixed(3),
        idleCpuMs: +idleCpuMs.toFixed(2),
        idleCpuPercent: +((idleCpuMs / idleElapsedMs) * 100).toFixed(3),
        rssMiB: +(memory.rss / 1048576).toFixed(2),
        externalMiB: +(memory.external / 1048576).toFixed(2),
      }),
    );
  } finally {
    closing = true;
    clearTimeout(timeout);
    try {
      if (port?.isOpen) await call(port, 'close');
    } finally {
      child.kill();
      await closed;
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
