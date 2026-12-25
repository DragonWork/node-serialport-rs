// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { getLength, localBuffer, writeSlice, writeView } from './buffers';
import { modemOptions, validateRustOptions, validateBaudRate, validateSetOptions } from './options';
import type {
  RustOpenOptions,
  RustPort,
  BindingsErrorOptions,
  SerialPortErrorCode,
  SetOptions,
  UpdateOptions,
} from '../public-api';
import type { NativeAddon, NativeHandle, NativeEvent, ControlOperation } from './native';
let native: NativeAddon | undefined;
const loadNative = (): NativeAddon => (native ??= (require('./native') as typeof import('./native')).loadNative());
const CHUNK_SIZE = 64 * 1024;
const MAX_WRITE_BUFFERS = 1024;
const PACKED_WRITE_SIZE = 4096;
const READ_SLOTS = 32;
const RESOLVED = Promise.resolve();

class BindingsError extends Error {
  canceled: boolean;
  code?: SerialPortErrorCode;
  errno?: number;
  path?: string;

  constructor(message: string, options: BindingsErrorOptions = {}) {
    super(message, options);
    this.canceled = options.canceled ?? false;
    this.code = options.code;
    this.errno = options.errno;
    this.path = options.path;
  }
}

function canceled(message = 'Port is closed') {
  return new BindingsError(message, { canceled: true });
}

interface Pending {
  resolve: (result?: NativeEvent) => void;
  reject: (error: unknown) => void;
  ordered: boolean;
}

class BindingPort {
  #writeScratch?: Buffer;
  declare openOptions: RustPort['openOptions'];
  declare isOpen: boolean;
  declare onClose?: (error: Error | null) => void;
  declare onData?: (data: Buffer) => void;
  declare _pending: Map<number, Pending>;
  declare _ordered: number;
  declare _nextId: number;
  declare _reading: boolean;
  declare _streaming: boolean;
  declare _readBytes: number;
  declare _readSlots: number;
  declare _closing: boolean;
  declare _finished: boolean;
  declare _failure: Error | null;
  declare _closed: Promise<void>;
  declare _resolveClosed: () => void;
  declare opened: Promise<BindingPort> & { cancel?: () => void };
  declare _resolveOpen: (port: BindingPort) => void;
  declare _rejectOpen: (error: Error) => void;
  declare _native: NativeHandle | null;
  declare _writePromise?: Promise<NativeEvent | void>;

  constructor(options: RustOpenOptions) {
    this.openOptions = Object.freeze(validateRustOptions(options));
    this.isOpen = false;
    this.onClose = undefined;
    this.onData = undefined;
    this._pending = new Map();
    this._ordered = 0;
    this._nextId = 1;
    this._reading = false;
    this._streaming = false;
    this._readBytes = 0;
    this._readSlots = 0;
    this._closing = false;
    this._finished = false;
    this._failure = null;
    this._closed = new Promise(resolve => {
      this._resolveClosed = resolve;
    });
    this.opened = new Promise<BindingPort>((resolve, reject) => {
      this._resolveOpen = resolve;
      this._rejectOpen = reject;
    });
    const { NativePort } = loadNative();
    // Keep native read callbacks in one FIFO, including data retained after a
    // listener throws. Reuse one microtask callback for singles and batches.
    let pendingRead: Buffer | Buffer[] | undefined;
    let queuedReads: (Buffer | Buffer[])[] | undefined;
    const retainRead = (events: Buffer[], offset: number): void => {
      if (pendingRead !== undefined) (queuedReads ??= []).unshift(pendingRead);
      pendingRead = events.slice(offset);
      // An already scheduled callback may now be responsible for this head
      // item, so add one callback to keep every queued read covered.
      queueMicrotask(deliverRead);
    };
    const deliverRead = (): void => {
      const event = pendingRead;
      pendingRead = queuedReads?.shift();
      if (queuedReads?.length === 0) queuedReads = undefined;
      if (event === undefined) return;
      if (!Array.isArray(event)) {
        if (this.isOpen) {
          this._readBytes -= event.length;
          this._readSlots--;
          this.onData?.(event);
        }
      } else {
        this._deliverBatch(event, 0, retainRead);
      }
    };
    this._native = new NativePort(
      this.openOptions,
      (error, event) => {
        if (error) {
          this._failure = error;
          this._native?.close();
        } else if (Buffer.isBuffer(event) || Array.isArray(event)) {
          if (pendingRead === undefined) pendingRead = event;
          else (queuedReads ??= []).push(event);
          // Retain one microtask per native callback, including the first-buffer
          // continuation boundary, while reusing the dispatch callback.
          queueMicrotask(deliverRead);
        } else this._event(event);
      },
      Buffer.allocUnsafe,
    );
  }

  _deliverBatch(events: Buffer[], offset = 0, retain?: (events: Buffer[], offset: number) => void) {
    let index = offset;
    try {
      while (index < events.length && this.isOpen) {
        const data = events[index++];
        this._readBytes -= data.length;
        this._readSlots--;
        this.onData?.(data);
      }
    } finally {
      // An application that handles an uncaught listener exception must not lose
      // the remaining native buffers or their credits. The native callback uses
      // retain to put them ahead of later reads; direct callers keep the fallback.
      if (index < events.length && this.isOpen) {
        if (retain) retain(events, index);
        else queueMicrotask(() => this._deliverBatch(events, index));
      }
    }
  }

  _event(event: NativeEvent) {
    if (event.kind === 'open') {
      if (!this._closing) {
        this.isOpen = true;
        this._resolveOpen(this);
      }
      return;
    }
    if (event.kind === 'close') {
      const error = event.message ? this._nativeError(event) : null;
      // An inline write may already have failed before an explicit close cancels other requests.
      if (event.id && error) this._settle(event.id, error);
      this._finishClose(this._failure || error);
      return;
    }
    this._settle(event.id, event.kind === 'error' ? this._nativeError(event) : null, event);
  }

  _nativeError(event: NativeEvent) {
    return new BindingsError(event.message || 'Serial operation failed', {
      code: event.code ?? undefined,
      errno: event.errno ?? undefined,
      path: this.openOptions.path,
    });
  }

  _settle(id: number, error: unknown, result?: NativeEvent) {
    const pending = this._pending.get(id);
    if (!pending) return;
    this._pending.delete(id);
    if (pending.ordered) this._ordered--;
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  _finishClose(error: Error | null) {
    if (this._finished) return;
    this._finished = true;
    this.#writeScratch = undefined;
    const wasOpen = this.isOpen;
    const intentional = this._closing;
    // Streams acknowledge I/O failures through close(); isOpen must allow that call.
    // Rust has already released the descriptor, even if the consumer never closes.
    if (!wasOpen || intentional) this._native = null;
    const reason: Error & { disconnected?: boolean } = intentional ? canceled() : error || canceled();
    if (!intentional && wasOpen) reason.disconnected = true;
    this._rejectOpen(reason);
    for (const pending of this._pending.values()) pending.reject(reason);
    this._pending.clear();
    this._ordered = 0;
    this._resolveClosed();
    this.onClose?.(intentional ? null : reason);
  }

  _request(
    op: ControlOperation | 'read' | 'write' | 'writev',
    value = 0,
    data?: Buffer | Buffer[] | SetOptions,
  ): Promise<NativeEvent | void> {
    if (!this.isOpen || this._closing) return Promise.reject(canceled());
    if (this._pending.size >= 64) return Promise.reject(new Error('Too many pending serial operations'));
    const id = this._id();
    const ordered = op !== 'read';
    if (ordered) this._ordered++;
    try {
      let completed = false;
      if (op === 'read') this._native!.read(id, value);
      else if (op === 'write') completed = this._native!.write(id, localBuffer(data as Buffer), this._ordered === 1);
      else if (op === 'writev') {
        const buffers = data as Buffer[];
        // Packing snapshots shared views into private storage before Rust borrows it.
        const packed = buffers.length >= 8 && value <= PACKED_WRITE_SIZE ? this.#packWrite(buffers, value) : undefined;
        if (packed) completed = this._native!.write(id, packed, this._ordered === 1);
        else {
          for (let i = 0; i < buffers.length; i++) buffers[i] = localBuffer(buffers[i]);
          completed = this._native!.writev(id, buffers, value, this._ordered === 1);
        }
      } else if (op === 'set' && data) this._native!.set(id, data as SetOptions);
      else this._native!.request(id, op, value);
      if (completed) {
        this._ordered--;
        return RESOLVED;
      }
    } catch (error) {
      if (ordered) this._ordered--;
      return Promise.reject(error);
    }
    // Native completions cannot run until this JS call yields. Only queued
    // operations need a pending record and a separately allocated Promise.
    return new Promise<NativeEvent | void>((resolve, reject) => {
      this._pending.set(id, { resolve, reject, ordered });
    });
  }

  #packWrite(buffers: Buffer[], hint: number): Buffer | undefined {
    // Native writes snapshot any queued suffix before returning, so this storage can be reused.
    if (!this.#writeScratch || this.#writeScratch.length < hint) this.#writeScratch = Buffer.alloc(hint);
    const scratch = this.#writeScratch;
    let offset = 0;
    for (const buffer of buffers) {
      const length = getLength.call(buffer);
      // An earlier view may have grown while the caller's array was traversed.
      if (length > scratch.length - offset) return undefined;
      if (length) scratch.set(buffer, offset);
      offset += length;
    }
    return offset === scratch.length ? scratch : scratch.subarray(0, offset);
  }

  _id() {
    let id;
    do {
      id = this._nextId;
      this._nextId = id === 0xffffffff ? 1 : id + 1;
    } while (this._pending.has(id));
    return id;
  }

  cancelOpen() {
    // The stream's open handler may still be queued after the port opened.
    // It owns the normal close in that case.
    if (this.isOpen) return;
    this._closing = true;
    this._native?.close();
  }

  async close() {
    if (!this.isOpen || this._closing) throw new Error('Port is not open');
    this._closing = true;
    this.isOpen = false;
    this._native!.close();
    await this._closed;
    this._native = null;
  }

  async readChunk(length: number): Promise<Buffer> {
    if (!Number.isInteger(length) || length < 1) throw new TypeError('Invalid read length');
    if (this._reading || this._streaming) throw new Error('Read already pending');
    this._reading = true;
    try {
      return (await this._request('read', Math.min(length, CHUNK_SIZE)))!.data!;
    } finally {
      this._reading = false;
    }
  }

  startReading(length: number) {
    if (!this.isOpen || this._closing) throw canceled();
    if (this._reading) throw new Error('Read already pending');
    const window = Math.max(1, Math.min(length, CHUNK_SIZE));
    this._streaming = true;
    if (this._readBytes <= window / 2 || this._readSlots <= READ_SLOTS / 2) {
      const bytes = window - this._readBytes;
      const slots = READ_SLOTS - this._readSlots;
      if (bytes > 0 && slots > 0) {
        this._native!.readCredit(bytes, slots);
        this._readBytes += bytes;
        this._readSlots += slots;
      }
    }
  }

  async read(buffer: Buffer, offset: number, length: number) {
    if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer');
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(length) ||
      offset < 0 ||
      length < 1 ||
      offset + length > getLength.call(buffer)
    )
      throw new RangeError('Invalid read range');
    const data = await this.readChunk(length);
    if (offset + length > getLength.call(buffer)) throw new RangeError('Read buffer changed size');
    return { buffer, bytesRead: data.copy(buffer, offset) };
  }

  async write(buffer: Buffer): Promise<void> {
    if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer');
    if (this._writePromise) throw new Error('Write already pending');
    this._writePromise = RESOLVED;
    try {
      const length = buffer.length;
      buffer = writeView(buffer, length);
      if (!this.isOpen || this._closing) throw canceled();
      if (length > CHUNK_SIZE) this._writePromise = this.#writeBatches([buffer]);
      else if (length) {
        if (this._pending.size >= 64) throw new Error('Too many pending serial operations');
        const id = this._id();
        this._ordered++;
        let completed;
        try {
          completed = this._native!.write(id, localBuffer(buffer), this._ordered === 1);
        } catch (error) {
          this._ordered--;
          throw error;
        }
        if (completed) this._ordered--;
        // Native completions cannot run until this JS call yields.
        else
          this._writePromise = new Promise<NativeEvent | void>((resolve, reject) => {
            this._pending.set(id, { resolve, reject, ordered: true });
          });
      }
      await this._writePromise;
    } finally {
      this._writePromise = undefined;
    }
  }

  async writev(buffers: readonly Buffer[]): Promise<void> {
    if (!Array.isArray(buffers)) throw new TypeError('Expected an array of Buffers');
    if (this._writePromise) throw new Error('Write already pending');
    // Reserve the writer before an array getter can submit a nested write.
    this._writePromise = RESOLVED;
    try {
      // Check every view before a full batch can reach the device.
      const inputs: Buffer[] = [];
      for (let i = 0, count = buffers.length; i < count; i++) {
        const input = buffers[i];
        if (!Buffer.isBuffer(input)) throw new TypeError('Expected an array of Buffers');
        inputs.push(writeView(input, input.length));
      }
      if (!this.isOpen || this._closing) throw canceled();
      this._writePromise = this.#submitVector(inputs);
      await this._writePromise;
    } finally {
      this._writePromise = undefined;
    }
  }

  #submitVector(buffers: Buffer[]) {
    if (buffers.length > MAX_WRITE_BUFFERS) return this.#writeBatches(buffers);
    // A later getter may have resized an earlier view. Use the actual lengths
    // to decide whether we can submit the validated array as a single batch.
    let size = 0;
    for (const buffer of buffers) {
      const length = getLength.call(buffer);
      if (!length || size + length > CHUNK_SIZE) return this.#writeBatches(buffers);
      size += length;
    }
    return size ? this.#submitBatch(buffers, size) : RESOLVED;
  }

  async #writeBatches(buffers: readonly Buffer[]) {
    let batch: Buffer[] = [];
    let size = 0;
    for (const buffer of buffers) {
      const length = getLength.call(buffer);
      for (let offset = 0; offset < length;) {
        const count = Math.min(length - offset, CHUNK_SIZE - size);
        batch.push(count === length ? buffer : writeSlice(buffer, offset, count));
        offset += count;
        size += count;
        if (size === CHUNK_SIZE || batch.length === MAX_WRITE_BUFFERS) {
          await this.#submitBatch(batch, size);
          batch = [];
          size = 0;
        }
      }
    }
    if (size) await this.#submitBatch(batch, size);
  }

  #submitBatch(batch: Buffer[], size: number) {
    return batch.length === 1 ? this._request('write', size, batch[0]) : this._request('writev', size, batch);
  }

  async update(options: UpdateOptions) {
    const baudRate = validateBaudRate(options?.baudRate);
    await this._request('update', baudRate);
  }

  async set(options: SetOptions = {}) {
    const flags = modemOptions(validateSetOptions(options), this.openOptions);
    if (flags.lowLatency === undefined && Object.hasOwn(flags, 'rts')) {
      await this._request('set', Number(flags.dtr) | (Number(flags.rts) << 1) | (Number(flags.brk) << 2));
    } else await this._request('set', 0, flags);
  }

  async get() {
    const { cts, dsr, dcd, lowLatency } = (await this._request('get'))!;
    const status = { cts: cts!, dsr: dsr!, dcd: dcd! };
    return typeof lowLatency === 'boolean' ? { ...status, lowLatency } : status;
  }
  async getBaudRate() {
    return { baudRate: (await this._request('getBaudRate'))!.baudRate! };
  }
  async flush() {
    await this._request('flush');
  }
  async drain() {
    // A getter can request a drain before the write has submitted its first batch.
    if (this._writePromise === RESOLVED) await RESOLVED;
    if (this._writePromise) await this._writePromise;
    await this._request('drain');
  }
}

const RustBinding = {
  async list() {
    return (await loadNative().listPorts()).map(port => ({
      path: port.path,
      manufacturer: port.manufacturer ?? undefined,
      serialNumber: port.serialNumber ?? undefined,
      vendorId: port.vendorId ?? undefined,
      productId: port.productId ?? undefined,
      pnpId: port.pnpId ?? undefined,
      locationId: port.locationId ?? undefined,
      friendlyName: port.friendlyName ?? undefined,
    }));
  },
  open(options: RustOpenOptions) {
    try {
      const port = new BindingPort(options);
      port.opened.cancel = () => port.cancelOpen();
      return port.opened;
    } catch (error) {
      return Promise.reject(error);
    }
  },
};

export const autoDetect = () => RustBinding;
export { RustBinding, BindingPort, BindingsError };
