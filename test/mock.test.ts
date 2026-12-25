// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { SerialPortMock, SerialPortStream, MockBinding, MockPortBinding, CanceledError } from '..';
import { call } from './helpers';

test.beforeEach(() => SerialPortMock.binding.reset());

test('async client methods retain stream semantics and typed control results', async t => {
  MockBinding.createPort('/mock/async', { echo: true, record: true });
  const port = new SerialPortMock({ path: '/mock/async', baudRate: 9600, autoOpen: false });
  port.on('error', () => {});
  t.after(() => port.destroy());
  await port.openAsync();
  const received = once(port, 'data');
  await port.writeAsync([0, 255, 42]);
  assert.deepEqual((await received)[0], Buffer.from([0, 255, 42]));
  // @ts-expect-error Exercise runtime validation for an invalid write.
  await assert.rejects(port.writeAsync(42), TypeError);
  await assert.rejects(port.updateAsync({ baudRate: 0 }), TypeError);
  assert.equal(port.baudRate, 9600);
  await port.updateAsync({ baudRate: 57600 });
  assert.deepEqual(await port.getBaudRateAsync(), { baudRate: 57600 });
  assert.deepEqual(await port.getAsync(), { cts: true, dsr: false, dcd: false });
  await port.setAsync({ dtr: false });
  await port.flushAsync();
  await port.drainAsync();
  await port.closeAsync();
  await assert.rejects(port.getBaudRateAsync(), /not open/);
  await port.openAsync();
  await port.closeAsync();
});

test('mock options are validated from one snapshot of caller properties', async t => {
  const path = '/mock/options';
  let ready = 0;
  MockBinding.createPort(path, {
    get readyData() {
      assert.equal(++ready, 1);
      return 'ready';
    },
  });
  let paths = 0;
  let rates = 0;
  const port = await MockBinding.open({
    get path() {
      assert.equal(++paths, 1);
      return path;
    },
    get baudRate() {
      assert.equal(++rates, 1);
      return 9600;
    },
  });
  t.after(() => port.close());
  assert.equal(port.openOptions.path, path);
  assert.equal(port.openOptions.baudRate, 9600);
  assert.deepEqual(port.port.readyData, Buffer.from('ready'));
  let flags = 0;
  await port.set({
    get dtr() {
      assert.equal(++flags, 1);
      return true;
    },
  });
  let updates = 0;
  await port.update({
    get baudRate() {
      assert.equal(++updates, 1);
      return 57600;
    },
  });
  assert.deepEqual(await port.getBaudRate(), { baudRate: 57600 });
});

test('a zero highWaterMark still reads bytes through a custom binding', async t => {
  MockBinding.createPort('/mock/unbuffered');
  const port = new SerialPortMock({ path: '/mock/unbuffered', baudRate: 9600, highWaterMark: 0, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  assert(port.port);
  const received = once(port, 'data');
  port.port.emitData('a');
  assert.deepEqual((await received)[0], Buffer.from('a'));
});

test('SerialPortMock supports echo and recording without hardware', { timeout: 5000 }, async t => {
  assert.equal(typeof SerialPortMock, 'function');
  assert.equal(MockBinding, SerialPortMock.binding);
  MockBinding.reset();
  MockBinding.createPort('/mock/echo', { echo: true, record: true });
  const port = new SerialPortMock({ path: '/mock/echo', baudRate: 115200, autoOpen: false });
  t.after(() => port.destroy());
  await call(port, 'open');
  assert(port.port);
  assert(port.port instanceof MockPortBinding);
  const data = once(port, 'data');
  const expected = Buffer.from([0, 0xff, 7]);
  await call(port, 'write', expected);
  assert.deepEqual((await data)[0], expected);
  assert.deepEqual(port.port.lastWrite, expected);
  assert.deepEqual(port.port.recording, expected);
  await call(port, 'close');
  assert.equal(port.isOpen, false);
});

test('mock discovery, metadata and serial numbers reset without prototype-key collisions', async () => {
  SerialPortMock.binding.createPort('__proto__', { manufacturer: 'Test', vendorId: '1234', productId: '5678' });
  const [info] = await SerialPortMock.list();
  assert.deepEqual(info, {
    path: '__proto__',
    manufacturer: 'Test',
    vendorId: '1234',
    productId: '5678',
    serialNumber: '1',
    pnpId: undefined,
    locationId: undefined,
  });
  info.path = 'changed';
  assert.equal((await SerialPortMock.list())[0].path, '__proto__');
  SerialPortMock.binding.reset();
  assert.deepEqual(await SerialPortMock.list(), []);
  SerialPortMock.binding.createPort('/mock/new');
  assert.equal((await SerialPortMock.list())[0].serialNumber, '1');
});

test('ready data obeys read limits and destination offsets', async t => {
  SerialPortMock.binding.createPort('/mock/ready', { readyData: Buffer.from([1, 2, 3, 4, 5]), maxReadSize: 2 });
  const port = await SerialPortMock.binding.open({ path: '/mock/ready', baudRate: 9600 });
  t.after(() => port.isOpen && port.close());
  const target = Buffer.alloc(6, 0xaa);
  assert.deepEqual(await port.read(target, 1, 4), { buffer: target, bytesRead: 2 });
  assert.deepEqual(target, Buffer.from([0xaa, 1, 2, 0xaa, 0xaa, 0xaa]));
  assert.equal((await port.read(target, 0, 4)).bytesRead, 2);
  assert.deepEqual(target.subarray(0, 2), Buffer.from([3, 4]));
  assert.equal((await port.read(target, 0, 4)).bytesRead, 1);
  assert.equal(target[0], 5);
});

test('close cancels pending reads and writes and permits reopening', async () => {
  MockBinding.createPort('/mock/cancel');
  const options = { path: '/mock/cancel', baudRate: 9600 };
  const port = await MockBinding.open(options);
  assert(port instanceof MockPortBinding);
  const isCanceled = (error: unknown) => error instanceof CanceledError && error.canceled === true;
  const read = assert.rejects(port.read(Buffer.alloc(4), 0, 4), isCanceled);
  const write = assert.rejects(port.write(Buffer.from([1])), isCanceled);
  await port.close();
  await Promise.all([read, write]);
  assert.equal(port.writeOperation, null);
  assert.throws(() => port.emitData('closed'), /closed/);
  const reopened = await SerialPortMock.binding.open(options);
  await reopened.close();
});

test('shared opens retain exclusive-lock protection until every connection closes', async () => {
  const binding = SerialPortMock.binding;
  binding.createPort('/mock/locks');
  const options = { path: '/mock/locks', baudRate: 9600 };
  const locked = await binding.open(options);
  await assert.rejects(binding.open({ ...options, lock: false }), /locked/);
  await locked.close();
  const a = await binding.open({ ...options, lock: false });
  const b = await binding.open({ ...options, lock: false });
  await assert.rejects(binding.open(options), /locked/);
  await a.close();
  await assert.rejects(binding.open(options), /locked/);
  const read = b.read(Buffer.alloc(1), 0, 1);
  b.emitData(Buffer.from([7]));
  assert.equal((await read).buffer[0], 7);
  await b.close();
  await (await binding.open(options)).close();
});

test('writes snapshot input, drain waits, and recording inspection does not mutate history', async t => {
  SerialPortMock.binding.createPort('/mock/writes', { record: true });
  const port = await SerialPortMock.binding.open({ path: '/mock/writes', baudRate: 9600 });
  t.after(() => port.isOpen && port.close());
  const data = Buffer.from([1, 2, 3]);
  const written = port.write(data);
  data.fill(0);
  await assert.rejects(port.write(data), /pending/);
  await port.drain();
  await written;
  assert.deepEqual(port.lastWrite, Buffer.from([1, 2, 3]));
  port.lastWrite.fill(0);
  port.recording.fill(0);
  assert.deepEqual(port.recording, Buffer.from([1, 2, 3]));
  await port.write(Buffer.from([4]));
  assert.deepEqual(port.recording, Buffer.from([1, 2, 3, 4]));
  port.recording = Buffer.alloc(0);
  assert.equal(port.recording.length, 0);
});

test('mock writes reserve the writer while taking a single snapshot of the requested bytes', async t => {
  const path = '/mock/snapshot';
  MockBinding.createPort(path);
  const port = await MockBinding.open({ path, baudRate: 9600 });
  t.after(() => port.close());
  const invalid = Object.defineProperty(Buffer.alloc(1), 'length', { value: 2 });
  await assert.rejects(port.write(invalid), RangeError);
  assert.equal(port.writeOperation, null);

  const pending: Promise<void>[] = [];
  const input = Object.defineProperty(Buffer.from('keep rest'), 'length', {
    get() {
      pending.push(assert.rejects(port.write(Buffer.from('nested')), /already pending/));
      pending.push(port.drain().then(() => assert.deepEqual(port.lastWrite, Buffer.from('keep'))));
      return 4;
    },
  });
  const written = port.write(input);
  input[0] = 0;
  await Promise.all([written, ...pending]);
  assert.equal(pending.length, 2);
  assert.equal(port.recording.length, 0);
});

test('mock controls, flushing and read validation are asynchronous and isolated by port', async t => {
  const binding = SerialPortMock.binding;
  binding.createPort('/mock/a');
  binding.createPort('/mock/b');
  const a = await binding.open({ path: '/mock/a', baudRate: 9600 });
  const b = await binding.open({ path: '/mock/b', baudRate: 115200 });
  t.after(() => Promise.all([a, b].filter(port => port.isOpen).map(port => port.close())));
  await a.update({ baudRate: 57600 });
  assert.deepEqual(await a.getBaudRate(), { baudRate: 57600 });
  assert.deepEqual(await b.getBaudRate(), { baudRate: 115200 });
  assert.equal(a.openOptions.baudRate, 9600);
  await a.set({ dtr: true, rts: false });
  assert.deepEqual(await a.get(), { cts: true, dsr: false, dcd: false });
  await a.set({ lowLatency: true });
  await a.set({ dtr: true });
  assert.equal((await a.get()).lowLatency, true);
  assert.equal((await b.get()).lowLatency, undefined);
  await a.set({ lowLatency: false });
  assert.equal((await a.get()).lowLatency, false);
  await assert.rejects(a.read(Buffer.alloc(1), -1, 1), RangeError);
  await assert.rejects(a.update({ baudRate: 0 }), TypeError);
  // @ts-expect-error Exercise runtime validation for malformed flags.
  await assert.rejects(a.set({ rts: 'yes' }), TypeError);
  a.emitData('discard');
  await a.flush();
  const read = a.read(Buffer.alloc(1), 0, 1);
  await assert.rejects(a.read(Buffer.alloc(1), 0, 1), /pending/);
  a.emitData('x');
  assert.equal((await read).buffer.toString(), 'x');
});

test('detaching a pending read destination rejects without consuming queued input', { timeout: 5000 }, async t => {
  SerialPortMock.binding.createPort('/mock/detach');
  const port = await SerialPortMock.binding.open({ path: '/mock/detach', baudRate: 9600 });
  t.after(() => port.isOpen && port.close());
  const target = Buffer.from(new ArrayBuffer(4));
  Object.defineProperty(target, 'length', { value: 4 });
  const rejected = assert.rejects(port.read(target, 0, 4), RangeError);
  structuredClone(target.buffer, { transfer: [target.buffer] });
  port.emitData(Buffer.from([1, 2]));
  await rejected;
  const read = await port.read(Buffer.alloc(4), 0, 4);
  assert.equal(read.bytesRead, 2);
  assert.deepEqual(read.buffer.subarray(0, 2), Buffer.from([1, 2]));
});

test('mock reads reject a shadowed range without consuming queued input', async t => {
  MockBinding.createPort('/mock/shadowed-length');
  const port = await MockBinding.open({ path: '/mock/shadowed-length', baudRate: 9600 });
  t.after(() => port.isOpen && port.close());
  const undersized = Buffer.alloc(2);
  Object.defineProperty(undersized, 'length', { value: 4 });
  port.emitData(Buffer.from([1, 2, 3, 4]));
  await assert.rejects(port.read(undersized, 0, 4), RangeError);
  const target = Buffer.alloc(4);
  assert.equal((await port.read(target, 0, 4)).bytesRead, 4);
  assert.deepEqual(target, Buffer.from([1, 2, 3, 4]));
});

test('mock reads fill an offset across fragments and preserve the unread suffix', async t => {
  MockBinding.createPort('/mock/parts', { maxReadSize: 4 });
  const port = await MockBinding.open({ path: '/mock/parts', baudRate: 9600 });
  t.after(() => port.close());
  for (const part of ['ab', 'c', 'def']) port.emitData(part);
  const target = Buffer.alloc(6, 0x2e);
  assert.equal((await port.read(target, 1, 5)).bytesRead, 4);
  assert.equal(target.toString(), '.abcd.');
  assert.equal((await port.read(target, 2, 4)).bytesRead, 2);
  assert.equal(target.toString(), '.aefd.');
});

test('corked stream writes retain order and a closed session cannot echo into its replacement', async t => {
  MockBinding.createPort('/mock/stream', { record: true, echo: true });
  const port = new SerialPortStream({ path: '/mock/stream', baudRate: 9600, autoOpen: false, binding: MockBinding });
  t.after(() => port.destroy());
  await call(port, 'open');
  assert(port.port);
  port.cork();
  const a = call(port, 'write', [1, 2]);
  const b = call(port, 'write', [3, 4]);
  port.uncork();
  await Promise.all([a, b]);
  assert.deepEqual(port.port.recording, Buffer.from([1, 2, 3, 4]));
  await call(port, 'close');
  await call(port, 'open');
  assert(port.port);
  const output: Buffer[] = [];
  port.on('data', data => output.push(data));
  await nextTurn();
  assert.deepEqual(output, []);
});

test('SerialPortMock operates when loading a native addon is prohibited', async () => {
  await promisify(execFile)(
    process.execPath,
    [
      '-e',
      `
    const assert = require('node:assert/strict');
    const {once} = require('node:events');
    const Module = require('node:module');
    const original = Module._load;
    Module._load = function(request, ...args) {
      if (request.endsWith('.node')) throw new Error('Unexpected native addon load');
      return original.call(this, request, ...args);
    };
    (async () => {
      const {SerialPortMock, MockBinding, MockPortBinding, CanceledError} = require(process.argv[1]);
      assert.equal(MockBinding, SerialPortMock.binding);
      assert.equal(new CanceledError('closed').canceled, true);
      MockBinding.createPort('/mock/pure-js', {echo: true});
      const port = new SerialPortMock({path: '/mock/pure-js', baudRate: 9600});
      await once(port, 'open');
      assert(port.port instanceof MockPortBinding);
      const reply = once(port, 'data');
      port.write('ok');
      assert.equal((await reply)[0].toString(), 'ok');
      await new Promise((resolve, reject) => port.close(error => error ? reject(error) : resolve()));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `,
      require.resolve('..'),
    ],
    { timeout: 5000 },
  );
});
