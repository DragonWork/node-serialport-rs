// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { constants } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { SerialPort, RustBinding, BindingsError } from '..';
import { pty, call, receiveBytes } from './helpers';

test('discovery returns the complete metadata shape without opening ports', async () => {
  const ports = await RustBinding.list();
  assert.ok(Array.isArray(ports));
  for (const port of ports) {
    assert.equal(typeof port.path, 'string');
    assert.deepEqual(Object.keys(port).sort(), [
      'friendlyName',
      'locationId',
      'manufacturer',
      'path',
      'pnpId',
      'productId',
      'serialNumber',
      'vendorId',
    ]);
  }
});

test('validates settings before opening', () => {
  assert.throws(() => new SerialPort({ path: '', baudRate: 9600 }), /path/);
  assert.throws(() => new SerialPort({ path: '/invalid', baudRate: NaN }), /baudRate/);
  // @ts-expect-error Invalid widths must also be rejected at runtime.
  assert.throws(() => new SerialPort({ path: '/invalid', baudRate: 9600, dataBits: 9 }), /dataBits/);
});

test('native options use the validated snapshot and reject malformed control flags', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  let paths = 0;
  let rates = 0;
  const binding = await RustBinding.open({
    get path() {
      assert.equal(++paths, 1);
      return terminal.path;
    },
    get baudRate() {
      assert.equal(++rates, 1);
      return 115200;
    },
  });
  t.after(() => binding.isOpen && binding.close());
  let updates = 0;
  await binding.update({
    get baudRate() {
      assert.equal(++updates, 1);
      return 57600;
    },
  });
  assert.deepEqual(await binding.getBaudRate(), { baudRate: 57600 });
  for (const flags of [null, [], 'invalid', false, { dtr: 1 }, { rts: 'true' }]) {
    // @ts-expect-error Deliberately malformed options exercise the native boundary.
    await assert.rejects(binding.set(flags), TypeError);
  }
  assert.equal(binding.isOpen, true);
});

test('failed open settles asynchronously', async () => {
  const port = new SerialPort({ path: '/no-such-serial-device', baudRate: 115200, autoOpen: false });
  await assert.rejects(call(port, 'open'));
  assert.equal(port.opening, false);
  assert.equal(port.isOpen, false);
});

test('the async client writes, queries live baud rate and closes a native connection', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  port.on('error', () => {});
  t.after(() => port.destroy());
  await port.openAsync();
  await port.writeAsync('hello');
  assert.equal(await terminal.command('read 5'), Buffer.from('hello').toString('hex'));
  await port.updateAsync({ baudRate: 57600 });
  assert.deepEqual(await port.getBaudRateAsync(), { baudRate: 57600 });
  await port.drainAsync();
  await port.closeAsync();
  assert.equal(port.isOpen, false);
});

test('aborting an open stream releases its native connection and exclusive lock', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const controller = new AbortController();
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false, signal: controller.signal });
  t.after(() => port.destroy());
  await call(port, 'open');
  port.resume();
  const failed = once(port, 'error');
  const closed = new Promise(resolve => port.once('close', resolve));
  controller.abort('shutdown');
  await closed;
  const [error] = await failed;
  assert.equal(error.code, 'ABORT_ERR');
  assert.equal(error.cause, 'shutdown');
  assert.equal(port.destroyed, true);
  assert.equal(port.isOpen, false);
  const replacement = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  await replacement.close();
});

test('binary duplex transfers and Promise continuations', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  const expected = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const [received] = await Promise.all([
    receiveBytes(port, expected.length),
    terminal.command(`write ${expected.toString('hex')}`),
  ]);
  assert.deepEqual(received, expected);
  await call(port, 'write', expected);
  assert.equal(await terminal.command('read 256'), expected.toString('hex'));
  await call(port, 'drain');
  await call(port, 'close');
  assert.equal(port.isOpen, false);
});

test(
  'unsupported Linux PTY modem controls report ENOTTY and leave the port usable',
  {
    skip: process.platform !== 'linux',
    timeout: 5000,
  },
  async t => {
    const terminal = await pty(t);
    const expected = {
      code: 'ENOTTY',
      errno: constants.errno.ENOTTY,
      message: 'Not a typewriter',
      path: terminal.path,
    };
    const options = { path: terminal.path, baudRate: 115200 };
    for (const dtrOnOpen of [false, true]) await assert.rejects(RustBinding.open({ ...options, dtrOnOpen }), expected);
    const port = await RustBinding.open(options);
    t.after(() => port.isOpen && port.close());
    await assert.rejects(port.set({ dtr: true }), expected);
    await assert.rejects(port.set({ dtr: false }), expected);
    await assert.rejects(port.get(), expected);
    await port.write(Buffer.from('ok'));
    assert.equal(await terminal.command('read 2'), '6f6b');
  },
);

test('Linux driver-only updates leave modem lines alone', { skip: process.platform !== 'linux' }, async t => {
  const terminal = await pty(t);
  const options = { path: terminal.path, baudRate: 115200 };
  const port = await RustBinding.open(options);
  t.after(() => port.isOpen && port.close());
  await port.set({ lowLatency: false });
  await assert.rejects(port.set({ lowLatency: true }), { code: 'ENOTTY' });
  await assert.rejects(port.set({ lowLatency: false, dtr: false }), { code: 'ENOTTY' });
  await port.close();
  const stream = new SerialPort({ ...options, autoOpen: false });
  t.after(() => stream.destroy());
  await stream.openAsync();
  await stream.setAsync({ lowLatency: false });
  await assert.rejects(stream.setAsync({ brk: true, lowLatency: false }), { code: 'ENOTTY' });
});

test('native operation callbacks retain their caller AsyncLocalStorage context', { timeout: 5000 }, async t => {
  const context = new AsyncLocalStorage();
  t.after(() => context.disable());
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  for (const [method, args] of [
    ['open', []],
    ['write', [Buffer.from([42])]],
    ['update', [{ baudRate: 9600 }]],
    ['drain', []],
    ['close', []],
  ] as const) {
    const store = { method };
    const result = await context.run(
      store,
      () =>
        new Promise<{ error?: Error | null; store: unknown; receiver: unknown }>(resolve => {
          (port[method] as (...values: unknown[]) => unknown).call(
            port,
            ...args,
            function (this: unknown, error?: Error | null) {
              resolve({ error, store: context.getStore(), receiver: this });
            },
          );
        }),
    );
    assert.equal(result.error, null);
    assert.equal(result.store, store, `${method} callback lost its caller context`);
    if (method !== 'write') assert.equal(result.receiver, port);
    if (method === 'write') assert.equal(await terminal.command('read 1'), '2a');
  }
});

test(
  'received buffers remain valid after close and garbage collection',
  { timeout: 5000, skip: typeof global.gc !== 'function' },
  async t => {
    const terminal = await pty(t);
    const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
    t.after(() => port.destroy());
    await call(port, 'open');
    const expected = Buffer.from(Array.from({ length: 32 * 1024 + 32 }, (_, i) => (i * 17) & 255));
    const chunks: Buffer[] = [];
    let length = 0;
    const received = new Promise<void>(resolve => {
      port.on('data', data => {
        assert(Buffer.isBuffer(data));
        chunks.push(data);
        length += data.length;
        if (length >= expected.length) resolve();
      });
    });
    const first = once(port, 'data');
    await terminal.command(`write ${expected.subarray(0, 32).toString('hex')}`);
    await first;
    await terminal.command(`write ${expected.subarray(32).toString('hex')}`);
    await received;
    await call(port, 'close');
    global.gc!();
    for (let i = 0; i < 256; i++) Buffer.allocUnsafe(1024).fill(0xa5);
    global.gc!();
    assert.deepEqual(Buffer.concat(chunks), expected);
  },
);

test(
  'small received buffers stay independent across later reads and buffer-size changes',
  { timeout: 10000 },
  async t => {
    const terminal = await pty(t);
    const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
    t.after(() => port.destroy());
    const chunks: Buffer[] = [];
    const payloads = [];
    let length = 0;
    let target = 0;
    let complete!: () => void;
    port.on('data', data => {
      assert(Buffer.isBuffer(data));
      chunks.push(data);
      length += data.length;
      if (length === target) complete();
    });
    await call(port, 'open');
    for (let round = 0; round < 3; round++) {
      for (const size of [1, 31, 32, 63, 64, 65, 95, 96, 97, 1024, 32]) {
        const payload = Buffer.from(Array.from({ length: size }, (_, index) => (index * 17 + size + round) & 255));
        payloads.push(payload);
        target += size;
        const received = new Promise<void>(resolve => {
          complete = resolve;
        });
        await Promise.all([received, terminal.command(`write ${payload.toString('hex')}`)]);
      }
    }
    await call(port, 'close');
    global.gc?.();
    for (let i = 0; i < 256; i++) Buffer.allocUnsafe(1024).fill(0xa5);
    global.gc?.();
    assert.deepEqual(Buffer.concat(chunks), Buffer.concat(payloads));
  },
);

test('pending native read cancels on close and bindings can reopen', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  for (let i = 0; i < 10; i++) {
    const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    const buffer = Buffer.alloc(128);
    const read = assert.rejects(
      binding.read(buffer, 0, buffer.length),
      error => error instanceof BindingsError && error.canceled === true,
    );
    await binding.close();
    await read;
  }
});

test('flush discards queued input and preserves a pending read', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => binding.isOpen && binding.close());

  await terminal.command('write 7374616c65');
  await binding.flush();
  const buffer = Buffer.alloc(1);
  let settled = false;
  const reading = binding.read(buffer, 0, 1);
  reading.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await delay(25);
  assert.equal(settled, false, 'flush left stale input available');

  await binding.flush();
  await delay(25);
  assert.equal(settled, false, 'flush settled the pending read');
  await terminal.command('write a5');
  assert.equal((await reading).bytesRead, 1);
  assert.deepEqual(buffer, Buffer.from([0xa5]));
});

test('baud updates preserve an outstanding read', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => binding.isOpen && binding.close());

  for (const baudRate of [57600, 115200]) {
    const buffer = Buffer.alloc(1);
    const reading = binding.read(buffer, 0, 1);
    await binding.update({ baudRate });
    assert.deepEqual(await binding.getBaudRate(), { baudRate });
    await terminal.command('write 5a');
    assert.equal((await reading).bytesRead, 1);
    assert.deepEqual(buffer, Buffer.from([0x5a]));
  }
});

test('close during opening cancels without a stray open', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  let opens = 0;
  port.on('open', () => opens++);
  const opened = assert.rejects(call(port, 'open'), { canceled: true });
  await call(port, 'close');
  await opened;
  assert.equal(opens, 0);
  assert.equal(port.isOpen, false);
});

test('disconnect emits one close and releases resources', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  port.resume();
  const closed = once(port, 'close');
  await terminal.hangup();
  assert.equal((await closed)[0].disconnected, true);
  assert.equal(port.isOpen, false);
});

for (const method of ['write', 'writev'] as const) {
  test(
    `an inline ${method} error survives an immediate close`,
    { skip: process.platform !== 'linux', timeout: 5000 },
    async t => {
      const terminal = await pty(t);
      const port = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
      t.after(() => port.isOpen && port.close());
      await terminal.hangup();
      const part = Buffer.from('x');
      const write = method === 'write' ? port.write(part) : port.writev([part, part]);
      const failed = assert.rejects(write, error => {
        assert(error instanceof BindingsError);
        assert.equal(error.path, terminal.path);
        assert.equal(error.canceled, false);
        assert(Number.isInteger(error.errno));
        return true;
      });
      await Promise.all([failed, port.close()]);
    },
  );
}

test(
  'a disconnected binding remains closable until its consumer acknowledges the failure',
  { timeout: 5000 },
  async t => {
    const terminal = await pty(t);
    const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    t.after(() => binding.isOpen && binding.close());
    const read = assert.rejects(binding.read(Buffer.alloc(1), 0, 1), { disconnected: true });
    await terminal.hangup();
    await read;
    assert.equal(binding.isOpen, true);
    await assert.rejects(binding.getBaudRate(), /closed/);
    await binding.close();
    assert.equal(binding.isOpen, false);
    await assert.rejects(binding.close(), /not open/);
    await assert.rejects(binding.read(Buffer.alloc(1), 0, 1), { canceled: true });
  },
);

test(
  'a native callback allocation failure closes once and releases the exclusive port lock',
  { timeout: 5000 },
  async t => {
    const terminal = await pty(t);
    const allocator = Buffer.allocUnsafe;
    let port;
    try {
      // Capture a failing allocator for this connection only, before any asynchronous work runs.
      Buffer.allocUnsafe = () => Buffer.alloc(0);
      port = new SerialPort({ path: terminal.path, baudRate: 115200 });
    } finally {
      Buffer.allocUnsafe = allocator;
    }
    t.after(() => port.destroy());
    await once(port, 'open');
    const binding = port.port!;
    let closes = 0;
    port.on('close', () => closes++);
    const closed = once(port, 'close');
    port.resume();
    await terminal.command('write 0102');
    const [error] = await closed;
    assert.equal(error.disconnected, true);
    assert.match(error.message, /Invalid read buffer allocation/);
    assert.equal(binding.isOpen, false);
    const replacement = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    await replacement.close();
    assert.equal(closes, 1);
  },
);

test('queued write before open and sequential reopen', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const port = new SerialPort({ path: terminal.path, baudRate: 9600, autoOpen: false });
  t.after(() => port.destroy());
  const written = call(port, 'write', [0, 10, 13, 255]);
  await call(port, 'open');
  await written;
  assert.equal(await terminal.command('read 4'), '000a0dff');
  await call(port, 'close');
  await call(port, 'open');
  const [received] = await Promise.all([receiveBytes(port, 2), terminal.command('write abcd')]);
  assert.equal(received.toString('hex'), 'abcd');
  await call(port, 'close');
});

test('binding read copies only the requested range', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => binding.isOpen && binding.close());
  const buffer = Buffer.alloc(8, 0xaa);
  const received = binding.read(buffer, 2, 3);
  await terminal.command('write 010203');
  const result = await received;
  assert.equal(result.buffer, buffer);
  assert.equal(result.bytesRead, 3);
  assert.equal(buffer.toString('hex'), 'aaaa010203aaaaaa');
  await assert.rejects(binding.read(buffer, 9, 1), RangeError);

  const undersized = Buffer.alloc(2);
  Object.defineProperty(undersized, 'length', { value: 4 });
  await terminal.command('write 04050607');
  await assert.rejects(binding.read(undersized, 0, 4), RangeError);
  const remaining = Buffer.alloc(4);
  assert.equal((await binding.read(remaining, 0, 4)).bytesRead, 4);
  assert.deepEqual(remaining, Buffer.from([4, 5, 6, 7]));
  await binding.close();
});

test(
  'Linux VMIN waits for fragmented input and a zero minimum preserves hangups',
  {
    skip: process.platform !== 'linux',
    timeout: 5000,
  },
  async t => {
    const terminal = await pty(t);
    const options = { path: terminal.path, baudRate: 115200 };
    let port = await RustBinding.open({ ...options, vmin: 4, vtime: 0 });
    t.after(() => port.isOpen && port.close());
    let complete = false;
    const frame = port.readChunk(8).then(data => {
      complete = true;
      return data;
    });
    await terminal.command('write 010203');
    await port.getBaudRate();
    assert.equal(complete, false);
    await terminal.command('write 04');
    assert.deepEqual(await frame, Buffer.from([1, 2, 3, 4]));
    await port.close();
    port = await RustBinding.open({ ...options, vmin: 0, vtime: 0 });
    for (const byte of ['05', '06']) {
      const read = port.readChunk(32);
      await terminal.command(`write ${byte}`);
      assert.deepEqual(await read, Buffer.from(byte, 'hex'));
    }
    const disconnected = assert.rejects(port.readChunk(32));
    await terminal.hangup();
    await disconnected;
  },
);

test('pseudo-terminal baud rates can be queried and updated', { timeout: 5000 }, async t => {
  const terminal = await pty(t);
  const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
  t.after(() => binding.isOpen && binding.close());
  assert.deepEqual(await binding.getBaudRate(), { baudRate: 115200 });
  await binding.update({ baudRate: 57600 });
  assert.deepEqual(await binding.getBaudRate(), { baudRate: 57600 });
});

test(
  'a detached read destination rejects instead of reporting bytes it did not receive',
  { timeout: 5000 },
  async t => {
    const terminal = await pty(t);
    const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    t.after(() => binding.isOpen && binding.close());
    const buffer = Buffer.from(new ArrayBuffer(4));
    Object.defineProperty(buffer, 'length', { value: 4 });
    const rejected = assert.rejects(binding.read(buffer, 0, 4), RangeError);
    structuredClone(buffer.buffer, { transfer: [buffer.buffer] });
    await terminal.command('write 0102');
    await rejected;
    assert.equal(binding.isOpen, true);
    const next = binding.read(Buffer.alloc(4), 1, 2);
    await terminal.command('write 0304');
    const result = await next;
    assert.equal(result.bytesRead, 2);
    assert.equal(result.buffer.toString('hex'), '00030400');
  },
);

test(
  'shrinking a read destination is rejected before copying into it',
  {
    timeout: 5000,
    skip: typeof ArrayBuffer.prototype.resize !== 'function',
  },
  async t => {
    const terminal = await pty(t);
    const binding = await RustBinding.open({ path: terminal.path, baudRate: 115200 });
    t.after(() => binding.isOpen && binding.close());
    const store = new ArrayBuffer(8, { maxByteLength: 16 });
    const buffer = Buffer.from(store).fill(0xaa);
    Object.defineProperty(buffer, 'length', { value: 8 });
    const rejected = assert.rejects(binding.read(buffer, 2, 4), RangeError);
    store.resize(3);
    await terminal.command('write 01020304');
    await rejected;
    assert.deepEqual([...new Uint8Array(store)], [0xaa, 0xaa, 0xaa]);
  },
);
