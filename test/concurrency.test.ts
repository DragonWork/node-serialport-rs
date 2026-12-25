// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { promisify, types } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { SerialPort } from '..';
import type { NativeHandle } from '../ts/lib/native';
const { RustBinding } = require('../lib/binding') as typeof import('../ts/lib/binding');
import { pty, call, receiveBytes } from './helpers';
const { isSharedArrayBuffer } = types;

test('close can follow native open before the stream receives the port', { timeout: 5000 }, async t => {
  const peer = await pty(t);
  let closed!: Promise<void>;
  const port: SerialPort = new SerialPort({
    path: peer.path,
    baudRate: 115200,
    autoOpen: false,
    binding: {
      ...RustBinding,
      open(options) {
        const opening = RustBinding.open(options);
        closed = opening.then(() => port.closeAsync());
        return opening;
      },
    },
  });
  t.after(() => port.destroy());
  const canceled = assert.rejects(port.openAsync(), { canceled: true });
  await Promise.all([canceled, closed]);
  assert.equal(port.isOpen, false);
  assert.equal(port.closing, false);
});

test('drains recover after a write hits the pending request limit', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const backlog = Promise.all(Array.from({ length: 64 }, () => port.getBaudRate()));
  const rejected = port.writev([Buffer.from('A'), Buffer.from('B')]);
  await Promise.all([
    assert.rejects(rejected, /Too many pending/),
    assert.rejects(port.drain(), /Too many pending/),
    backlog,
  ]);
  await port.drain();
  await port.write(Buffer.from('C'));
  assert.equal(await terminal.command('read 1'), '43');
});

test(
  'I/O workers start lazily, remain bounded and retire after close',
  { timeout: 10000, skip: process.platform !== 'linux' },
  async t => {
    const terminals = await Promise.all(Array.from({ length: 8 }, () => pty(t)));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '-e',
        `
    const {readdirSync, readFileSync} = require('node:fs');
    const {availableParallelism} = require('node:os');
    const {setTimeout: delay} = require('node:timers/promises');
    const {RustBinding} = require(process.argv[1]);
    function count() {
      return readdirSync('/proc/self/task').filter(id => {
        try { return readFileSync('/proc/self/task/' + id + '/comm', 'utf8').trim() === 'serialport-rt'; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      }).length;
    }
    (async () => {
      const ports = [];
      const counts = [count()];
      try {
        for (const path of JSON.parse(process.argv[2])) {
          ports.push(await RustBinding.open({path, baudRate: 115200}));
          if (ports.length === 1 || ports.length === 2 || ports.length === 8) counts.push(count());
        }
        await ports[0].drain();
      } finally { await Promise.all(ports.map(port => port.close())); }
      for (let i = 0; count() && i < 100; i++) await delay(10);
      counts.push(count());
      console.log(JSON.stringify({counts, limit: Math.min(availableParallelism(), 4)}));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `,
        require.resolve('..'),
        JSON.stringify(terminals.map(terminal => terminal.path)),
      ],
      { timeout: 8000 },
    );
    const { counts, limit } = JSON.parse(stdout);
    assert.deepEqual(counts, [0, 1, Math.min(2, limit), limit, 0]);
  },
);

test('eight concurrent ports make independent progress while one writer stalls', { timeout: 10000 }, async t => {
  const terminals = await Promise.all(Array.from({ length: 8 }, () => pty(t)));
  const ports = terminals.map(({ path }) => new SerialPort({ path, baudRate: 115200, autoOpen: false }));
  for (const port of ports) {
    port.on('error', () => {});
    t.after(() => port.destroy());
  }
  await Promise.all(ports.map(port => call(port, 'open')));
  const stalled = assert.rejects(call(ports[0], 'write', Buffer.alloc(1024 * 1024)), { canceled: true });
  await Promise.all(
    ports.slice(1).map(async (port, index) => {
      const expected = Buffer.from(`port-${index}`);
      const [data] = await Promise.all([
        receiveBytes(port, expected.length),
        terminals[index + 1].command(`write ${expected.toString('hex')}`),
      ]);
      assert.deepEqual(data, expected);
      await call(port, 'write', expected);
      assert.equal(await terminals[index + 1].command(`read ${expected.length}`), expected.toString('hex'));
    }),
  );
  await Promise.all(ports.map(port => call(port, 'close')));
  await stalled;
});

test('an idle drain completes ahead of a later backpressured write', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const payload = Buffer.alloc(64 * 1024, 0x5a);
  await port.writev([]);
  for (const write of [() => port.write(payload), () => port.writev([payload])]) {
    const drained = port.drain();
    const [received] = await Promise.all([drained.then(() => terminal.command(`read ${payload.length}`)), write()]);
    assert.equal(received, payload.toString('hex'));
  }
});

test('an idle stream drain completes before a later backpressured write', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  port.on('error', () => {});
  t.after(() => port.destroy());
  await port.openAsync();
  const payload = Buffer.alloc(64 * 1024, 0x5a);
  const drained = port.drainAsync();
  const [received] = await Promise.all([
    drained.then(() => terminal.command(`read ${payload.length}`)),
    port.writeAsync(payload),
  ]);
  assert.equal(received, payload.toString('hex'));
});

test('corked drains finish before later writes, including before open', { timeout: 5000 }, async t => {
  for (const openFirst of [true, false]) {
    const terminal = await pty(t);
    const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
    port.on('error', () => {});
    t.after(() => port.destroy());
    if (openFirst) await port.openAsync();
    const payload = Buffer.alloc(64 * 1024, 0x5a);
    port.cork();
    const first = port.writeAsync('A');
    const drained = port.drainAsync();
    const last = port.writeAsync(payload);
    port.uncork();
    if (!openFirst) await port.openAsync();
    assert.equal(await terminal.command('read 1'), '41');
    const [received] = await Promise.all([drained.then(() => terminal.command(`read ${payload.length}`)), first, last]);
    assert.equal(received, payload.toString('hex'));
  }
});

test('a full control backlog does not block incoming read credits', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  let settled: Promise<PromiseSettledResult<unknown>[]> | undefined;
  t.after(async () => {
    if (port.isOpen) await port.close();
    await settled;
  });

  for (let round = 0; round < 2; round++) {
    // The peer does not read this output, so the first write holds the command queue.
    const payload = Buffer.alloc(64 * 1024, 0x33 + round);
    const requests: Promise<unknown>[] = [port.write(payload)];
    for (let i = 1; i < 64; i++) requests.push(port.getBaudRate());
    settled = Promise.allSettled(requests);
    assert.equal(port._pending.size, 64);
    // Bypass the JS limit to verify native admission and reservation rollback too.
    for (let i = 0; i < 3; i++) {
      assert.throws(() => port._native!.request(0xffffffff, 'getBaudRate', 0), /Too many pending serial operations/);
    }

    const received = new Promise(resolve => {
      port.onData = resolve;
    });
    port.startReading(1);
    await terminal.command('write a5');
    assert.deepEqual(await received, Buffer.from([0xa5]));
    assert.equal(await terminal.command(`read ${payload.length}`), payload.toString('hex'));
    assert((await settled).every(result => result.status === 'fulfilled'));
  }
});

test('ready receive bursts preserve progress and order for small writes', { timeout: 10000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  const bounded = <T>(promise: Promise<T>, milliseconds: number, operation: string) =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${operation} timed out`)), milliseconds);
      promise.then(
        value => {
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  t.after(async () => {
    if (port.isOpen) await bounded(port.close(), 2000, 'Cleanup close');
  });

  let resolvePrimed!: () => void;
  const primed = new Promise<void>(resolve => {
    resolvePrimed = resolve;
  });
  let resolveReceived!: () => void;
  const received = new Promise<void>(resolve => {
    resolveReceived = resolve;
  });
  const input = Buffer.alloc(999);
  for (let i = 0; i < input.length; i++) input[i] = i & 0xff;

  const chunks: Buffer[] = [];
  const writes = [];
  let writeChain = Promise.resolve();
  const inlineAttempts = [];
  const nativeWrite = port._native!.write;
  port._native!.write = function (id, data, allowInline) {
    const completed = nativeWrite.call(this, id, data, allowInline);
    if (allowInline) inlineAttempts.push(completed);
    return completed;
  };
  let receivedBytes = 0;
  let nextMarker = 0x41;
  let writeError;
  port.onData = data => {
    chunks.push(data);
    if (chunks.length === 1 && receivedBytes === 0) {
      // The first streaming byte primes the adaptive read size to 64 bytes.
      receivedBytes += data.length;
      resolvePrimed();
      return;
    }

    receivedBytes += data.length;
    // More input is already queued at the PTY. These writes may complete inline
    // or queue behind the active read burst.
    if (chunks.length > 1) {
      const marker = Buffer.from([nextMarker++]);
      writes.push(marker);
      writeChain = writeChain
        .then(() => port.write(marker))
        .catch(error => {
          writeError ??= error;
        });
    }
    if (receivedBytes >= input.length + 1) resolveReceived();
  };

  port.startReading(4096);
  await terminal.command('write 5a');
  await bounded(primed, 2000, 'Read-size priming');

  // Top up the byte window after the deliberately partial priming read.
  port.startReading(8192);
  await terminal.command(`write ${input.toString('hex')}`);
  await bounded(received, 4000, 'Ready receive burst');
  assert.deepEqual(Buffer.concat(chunks).subarray(1), input);
  assert(chunks.length >= 4, `Expected several ready chunks, received ${chunks.length}`);
  assert(inlineAttempts.length > 0, 'Expected at least one inline-write attempt');
  assert(writes.length >= 2, `Expected follower writes, received ${writes.length}`);

  await bounded(writeChain, 3000, 'Follower writes');
  assert.equal(writeError, undefined);
  const expectedWrites = Buffer.from(Array.from({ length: writes.length }, (_, index) => 0x41 + index));
  assert.equal(
    await bounded(terminal.command(`read ${expectedWrites.length}`), 3000, 'PTY write drain'),
    expectedWrites.toString('hex'),
  );
  await bounded(port.close(), 2000, 'Port close');
});

test('corked writes preserve order across batched native transfers', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  const expected = Buffer.from(Array.from({ length: 2048 }, (_, i) => i & 0xff));
  port.cork();
  const writes = Array.from(expected, byte => call(port, 'write', Buffer.from([byte])));
  port.uncork();
  // A macOS PTY may not drain until its peer consumes the output.
  const [received] = await Promise.all([terminal.command(`read ${expected.length}`), ...writes, call(port, 'drain')]);
  assert.equal(received, expected.toString('hex'));
  await call(port, 'close');
});

test('native writes snapshot borrowed memory before returning to JavaScript', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => {
    if (port.isOpen) return port.close();
  });
  const buffer = Buffer.alloc(1024, 0x5a);
  const expected = buffer.toString('hex');
  const written = port.write(buffer);
  buffer.fill(0);
  assert.equal(await terminal.command(`read ${buffer.length}`), expected);
  await written;
  await port.close();
});

test('vectored writes snapshot repeated and overlapping buffers', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const buffer = Buffer.from('overlapping');
  const parts = Object.freeze([buffer, buffer.subarray(3), buffer, buffer.subarray(0, 4)]);
  const expected = Buffer.concat(parts);
  const written = port.writev(parts);
  buffer.fill(0);
  assert.equal(await terminal.command(`read ${expected.length}`), expected.toString('hex'));
  await written;
});

test('uncongested vectored writes snapshot then complete inline', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());

  const input = Buffer.from('vector-inline');
  const parts = [input.subarray(0, 6), input.subarray(3), input.subarray(0, 3)];
  const expected = Buffer.concat(parts);
  let inline;
  let completed;
  const nativeWritev = port._native!.writev;
  port._native!.writev = function (id, buffers, length, allowInline) {
    inline = allowInline;
    completed = nativeWritev.call(this, id, buffers, length, allowInline);
    return completed;
  };

  const written = port.writev(parts);
  input.fill(0);
  assert.equal(await terminal.command(`read ${expected.length}`), expected.toString('hex'));
  await written;
  assert.equal(inline, true);
  assert.equal(completed, true);
  await port.close();
});

test('a rejected vectored submission releases write state for the next operation', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const failure = new Error('submission rejected');
  const original = port._native!.writev;
  let attempts = 0;
  t.mock.method(port._native!, 'writev', function (this: NativeHandle, ...args: Parameters<NativeHandle['writev']>) {
    if (++attempts === 1) throw failure;
    assert.equal(args[3], true, 'failed submission must not retain an ordering reservation');
    return original.apply(this, args);
  });
  await assert.rejects(port.writev([Buffer.from('discard'), Buffer.from('this')]), failure);
  await port.writev([Buffer.from('next'), Buffer.from(' packet')]);
  assert.equal(await terminal.command('read 11'), Buffer.from('next packet').toString('hex'));
  await port.drain();
  await port.close();
});

test('partial inline vectored writes queue only the snapshotted suffix', { timeout: 10000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());

  const first = Buffer.alloc(32 * 1024, 0x31);
  const second = Buffer.alloc(32 * 1024, 0x72);
  const expected = Buffer.concat([first, second]);
  const nativeWritev = port._native!.writev;
  let allowInline;
  let completed;
  port._native!.writev = function (id, buffers, length, inline) {
    allowInline = inline;
    completed = nativeWritev.call(this, id, buffers, length, inline);
    return completed;
  };

  let settled = false;
  let writeError;
  const written = port.writev([first, second]).then(
    () => {
      settled = true;
    },
    error => {
      settled = true;
      writeError = error;
    },
  );
  first.fill(0);
  second.fill(0);

  assert.equal(allowInline, true);
  assert.equal(completed, false);
  await delay(25);
  assert.equal(settled, false, 'vectored write completed while the PTY peer was paused');

  assert.equal(await terminal.command(`read ${expected.length}`), expected.toString('hex'));
  await written;
  assert.equal(writeError, undefined);
  assert.equal(settled, true);
  await port.close();
});

test('vectored write rejects when an array getter closes the port reentrantly', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());

  let closePromise;
  const buffers: Buffer[] = [];
  Object.defineProperty(buffers, 0, {
    get() {
      closePromise = port.close();
      return Buffer.from([0x5a]);
    },
  });
  buffers.length = 1;

  const nativeWritev = port._native!.writev;
  assert.throws(() => nativeWritev.call(port._native!, 1, buffers, 1, true), /Port is closed/);
  assert.ok(closePromise, 'array getter should have started port closure');
  await closePromise;
});

test('writes reserve the writer before invoking getters and read each input once', { timeout: 5000 }, async t => {
  const peer = await pty(t);
  const port = await RustBinding.open({ path: peer.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const nested: Promise<void>[] = [];
  const inputs = [Buffer.from('x')];
  Object.defineProperty(inputs, 0, {
    get() {
      nested.push(assert.rejects(port.write(Buffer.from('!')), /Write already pending/));
      return Buffer.from('A');
    },
  });
  await port.writev(inputs);
  const second = Object.defineProperty(Buffer.from('B'), 'length', {
    get() {
      nested.push(assert.rejects(port.writev(inputs), /Write already pending/));
      return 1;
    },
  });
  await port.write(second);
  await Promise.all(nested);
  assert.equal(nested.length, 2);
  assert.equal(await peer.command('read 2'), '4142');
});

test('vectored writes preserve immutable inputs across the native byte limit', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const parts = Object.freeze([Buffer.alloc(0), Buffer.alloc(48 * 1024, 0xa1), Buffer.alloc(32 * 1024, 0xb2)]);
  const expected = Buffer.concat(parts);
  const [received] = await Promise.all([terminal.command(`read ${expected.length}`), port.writev(parts)]);
  assert.equal(received, expected.toString('hex'));
  assert.equal(parts[1].length, 48 * 1024);
  assert.equal(parts[2].length, 32 * 1024);
});

test('writes validate all lengths before submitting the first native batch', { timeout: 5000 }, async t => {
  const peer = await pty(t);
  const port = await RustBinding.open({ path: peer.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const scalar = t.mock.method(port._native!, 'write', () => true);
  const vector = t.mock.method(port._native!, 'writev', () => true);
  const invalid = Object.defineProperty(Buffer.alloc(1), 'length', { value: 2 });
  await assert.rejects(port.writev([...Array(1024).fill(Buffer.from('x')), invalid]), RangeError);
  await assert.rejects(port.writev([Buffer.alloc(32768), Buffer.alloc(32768), invalid]), RangeError);
  assert.equal(scalar.mock.callCount(), 0);
  assert.equal(vector.mock.callCount(), 0);

  let reads = 0;
  const large = Object.defineProperty(Buffer.alloc(65537), 'length', {
    get() {
      assert.equal(++reads, 1);
      return 65537;
    },
  });
  await port.write(large);
  assert.equal(scalar.mock.callCount(), 2);
});

test('scalar and vectored writes respect a shadowed Buffer length', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const buffer = Buffer.from('ignore prefix unused').subarray(7);
  Object.defineProperties(buffer, {
    length: { value: 6 },
    byteOffset: { value: 0 },
    buffer: { value: new ArrayBuffer(16) },
  });
  await port.write(buffer);
  await port.writev([buffer, Buffer.from('!')]);
  assert.equal(await terminal.command('read 13'), Buffer.from('prefixprefix!').toString('hex'));
  const invalid = Object.defineProperty(Buffer.alloc(1), 'length', { value: 2 });
  await assert.rejects(port.write(invalid), RangeError);
  await assert.rejects(port.writev([invalid]), RangeError);
});

test(
  'fragmented writes snapshot shared and overlapping views behind an ordered control',
  { timeout: 5000 },
  async t => {
    const terminal = await pty(t);
    const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    t.after(() => port.isOpen && port.close());
    const source = Buffer.from('abcd');
    const shared = Buffer.from(new SharedArrayBuffer(2));
    shared.write('XY');
    const short = Buffer.from('z-unused');
    Object.defineProperty(short, 'length', { value: 1 });
    const parts = Object.freeze([source, shared, source.subarray(1, 3), short, shared, short, source, shared]);
    const control = port.getBaudRate();
    const first = port.writev(parts);
    source.fill(0);
    shared.fill(0);
    short.fill(0);
    await Promise.all([control, first]);
    await port.writev(Array(8).fill(Buffer.from('!')));
    const expected = Buffer.from('abcdXYbczXYzabcdXY!!!!!!!!');
    assert.equal(await terminal.command(`read ${expected.length}`), expected.toString('hex'));
  },
);

test('packed and vectored writes snapshot shared bytes at the size boundary', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => port.isOpen && port.close());
  const scalar = t.mock.method(port._native!, 'write');
  const vector = t.mock.method(port._native!, 'writev');
  for (const size of [4096, 4097]) {
    const shared = Buffer.from(new SharedArrayBuffer(513)).fill(0x5a);
    const parts = Array.from({ length: 8 }, (_, i) => shared.subarray(i & 1, (i & 1) + 512));
    parts[7] = shared.subarray(0, size - 7 * 512);
    const control = port.getBaudRate();
    const write = port.writev(Object.freeze(parts));
    shared.fill(0);
    const [bytes] = await Promise.all([terminal.command(`read ${size}`), control, write]);
    assert.equal(bytes, '5a'.repeat(size));
  }
  assert.equal(scalar.mock.callCount(), 1);
  assert.equal(vector.mock.callCount(), 1);
});

test(
  'fragmented writes use the actual lengths of views resized during submission',
  {
    skip: typeof ArrayBuffer.prototype.resize !== 'function',
    timeout: 5000,
  },
  async t => {
    const terminal = await pty(t);
    const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    t.after(() => port.isOpen && port.close());
    const maxByteLength = 64 * 1024 + 1;
    for (const size of [1, 32 * 1024, maxByteLength]) {
      const store = new ArrayBuffer(4, { maxByteLength });
      const parts: Buffer[] = Array(8).fill(Buffer.from('x'));
      const view = Buffer.from(store);
      parts[0] = view;
      parts[7] = Object.defineProperty(Buffer.from('!'), 'length', {
        get() {
          store.resize(size);
          new Uint8Array(store).fill(0x41);
          return 1;
        },
      });
      const written = port.writev(parts).then(() => port.write(Buffer.from('.')));
      // Buffer.from(store) can produce a fixed-length or a length-tracking view.
      const expected = Buffer.from('A'.repeat(view.length) + 'xxxxxx!.');
      const [received] = await Promise.all([terminal.command(`read ${expected.length}`), written]);
      assert.equal(received, expected.toString('hex'));
    }
  },
);

test('small writes complete asynchronously and stay behind queued controls', { timeout: 10000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => {
    if (port.isOpen) return port.close();
  });
  const byte = Buffer.from([0x5a, 0x5a]);
  for (let i = 0; i < 100; i++) {
    let returned = false;
    const order: string[] = [];
    const updated = port.update({ baudRate: i % 2 ? 115200 : 57600 }).then(() => order.push('update'));
    const writing = i % 2 ? port.writev([byte.subarray(0, 1), byte.subarray(1)]) : port.write(byte);
    const written = writing.then(() => {
      assert.equal(returned, true);
      order.push('write');
    });
    returned = true;
    await Promise.all([updated, written]);
    assert.deepEqual(order, ['update', 'write']);
  }
  assert.equal(await terminal.command('read 200'), '5a'.repeat(200));
  await port.close();
});

test('shared memory is snapshotted before native writes borrow it', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => {
    if (port.isOpen) return port.close();
  });
  const nativeWrite = port._native!.write;
  const nativeWritev = port._native!.writev;
  const check = (buffer: Buffer) =>
    assert.equal(isSharedArrayBuffer(buffer.buffer), false, 'Shared memory must not be borrowed by Rust');
  port._native!.write = function (id, buffer, inline) {
    check(buffer);
    return nativeWrite.call(this, id, buffer, inline);
  };
  port._native!.writev = function (id, buffers) {
    buffers.forEach(check);
    return nativeWritev.call(this, id, buffers);
  };
  const shared = Buffer.from(new SharedArrayBuffer(256)).fill(0x5a);
  await port.write(shared);
  assert.equal(await terminal.command('read 256'), '5a'.repeat(256));
  shared.fill(0xa5);
  await port.writev([shared.subarray(0, 128), shared.subarray(128)]);
  assert.equal(await terminal.command('read 256'), 'a5'.repeat(256));
  const getStore = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer')!.get!;
  port._native!.write = function (id, buffer, inline) {
    assert.equal(isSharedArrayBuffer(getStore.call(buffer)), false);
    return nativeWrite.call(this, id, buffer, inline);
  };
  Object.defineProperty(shared, 'buffer', { value: new ArrayBuffer(256) });
  let reads = 0;
  Object.defineProperty(shared, 'length', {
    get() {
      assert.equal(++reads, 1);
      return 256;
    },
  });
  await port.write(shared);
  assert.equal(await terminal.command('read 256'), 'a5'.repeat(256));
  await port.close();
});

test('stream read-ahead is bounded while paused and resumes without losing bytes', { timeout: 10000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false, highWaterMark: 4096 });
  t.after(() => port.destroy());
  await call(port, 'open');
  const readable = once(port, 'readable');
  port.read(0);
  const expected = Buffer.alloc(256 * 1024);
  for (let i = 0; i < expected.length; i++) expected[i] = i & 255;
  const written = terminal.command(`write ${expected.toString('hex')}`);
  // Cleanup can terminate the helper if an earlier assertion fails.
  written.catch(() => {});
  await readable;
  await t.waitFor(() => assert(port.readableLength >= port.readableHighWaterMark), { timeout: 3000 });
  assert(port.readableLength <= 8192, `Buffered ${port.readableLength} bytes`);
  const received = new Promise(resolve => {
    const chunks: Buffer[] = [];
    let length = 0;
    port.on('data', data => {
      chunks.push(data);
      length += data.length;
      if (length >= expected.length) resolve(Buffer.concat(chunks));
    });
  });
  port.resume();
  assert.deepEqual(await received, expected);
  await written;
  await call(port, 'close');
});

test('terminated Node worker releases its pending read and port lock', { timeout: 10000 }, async t => {
  const terminal = await pty(t);
  const worker = new Worker(
    `
    const {parentPort, workerData} = require('node:worker_threads');
    const {RustBinding} = require(workerData.root);
    RustBinding.open({path: workerData.path, baudRate: 115200}).then(port => {
      port.read(Buffer.alloc(32), 0, 32).catch(() => {});
      parentPort.postMessage('ready');
    });
  `,
    { eval: true, workerData: { root: require.resolve('..'), path: terminal.path } },
  );
  t.after(() => worker.terminate());
  assert.equal((await once(worker, 'message'))[0], 'ready');
  await worker.terminate();
  let binding;
  for (let i = 0; i < 100; i++) {
    try {
      binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
      break;
    } catch (error) {
      if (i === 99) throw error;
      await delay(10);
    }
  }
  assert(binding);
  await binding.close();
});

test('after receiving data, a waiting read does not busy-spin', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  const received = once(port, 'data');
  await terminal.command('write 01');
  await received;
  port.resume();
  await delay(30);
  const baseline = process.cpuUsage();
  await delay(300);
  const usage = process.cpuUsage(baseline);
  assert.ok(usage.user + usage.system < 150000, `Idle CPU: ${(usage.user + usage.system) / 1000} ms over 300 ms`);
  await call(port, 'close');
});

for (const mode of ['binding', 'stream']) {
  test(`${mode} callbacks advance promises on an otherwise idle event loop`, { timeout: 10000 }, async t => {
    const terminal = await pty(t);
    // Only the parent owns a watchdog and idle delays. A timer in the child could
    // hide a missing Node callback scope by flushing otherwise stranded promises.
    const child = promisify(execFile)(
      process.execPath,
      [
        '-e',
        `
      const assert = require('node:assert/strict');
      const {once} = require('node:events');
      const {RustBinding, SerialPort} = require(process.argv[1]);
      const mode = process.argv[3];
      const call = (port, method, ...args) => new Promise((resolve, reject) => {
        port[method](...args, error => error ? reject(error) : resolve());
      });
      (async () => {
        const options = {path: process.argv[2], baudRate: 115200, autoOpen: false};
        const port = mode === 'binding' ? await RustBinding.open(options) : new SerialPort(options);
        if (mode === 'stream') await call(port, 'open');
        process.stdout.write('ready');
        for (let i = 1; i <= 8; i++) {
          assert(!process.getActiveResourcesInfo().includes('Timeout'));
          const updated = mode === 'binding' ? port.update({baudRate: 115200}) : call(port, 'update', {baudRate: 115200});
          const read = mode === 'binding' ? port.readChunk(1) : once(port, 'data').then(([data]) => data);
          const written = mode === 'binding' ? port.write(Buffer.from([i])) : call(port, 'write', Buffer.from([i]));
          await Promise.all([updated, written]);
          assert.deepEqual(await read, Buffer.from([i]));
          await new Promise(resolve => process.nextTick(resolve));
          await Promise.resolve();
        }
        if (mode === 'binding') { await port.drain(); await port.close(); }
        else { await call(port, 'drain'); await call(port, 'close'); }
        process.stdout.write('complete');
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `,
        require.resolve('..'),
        terminal.path,
        mode,
      ],
      { timeout: 8000 },
    );
    t.after(() => child.child.kill());
    const exchange = (async () => {
      assert(child.child.stdout);
      const [ready] = await once(child.child.stdout, 'data');
      assert.equal(ready.toString(), 'ready');
      for (let i = 1; i <= 8; i++) {
        const expected = i.toString(16).padStart(2, '0');
        assert.equal(await terminal.command('read 1'), expected);
        await delay(25);
        await terminal.command(`write ${expected}`);
      }
    })();
    const [{ stdout }] = await Promise.all([child, exchange]);
    assert.equal(stdout, 'readycomplete');
  });
}
