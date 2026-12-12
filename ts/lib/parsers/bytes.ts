// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { getLength } from '../buffers';

const EMPTY = Buffer.alloc(0);

// Keep incoming chunks intact; copy only a frame that spans chunk boundaries.
class ByteQueue {
  #chunks: (Buffer | undefined)[] = [];
  #head = 0;
  #offset = 0;
  length = 0;

  append(buffer: Buffer) {
    if (buffer.length) {
      this.#chunks.push(buffer);
      this.length += buffer.length;
    }
  }

  peek(length: number): Buffer {
    if (!length) return EMPTY;
    if (length > this.length) throw new RangeError('Not enough buffered bytes');
    const first = this.#chunks[this.#head]!;
    if (first.length - this.#offset >= length) return first.subarray(this.#offset, this.#offset + length);
    const result = Buffer.allocUnsafe(length);
    this.copyTo(result, 0, length);
    return result;
  }

  copyTo(buffer: Buffer, offset: number, length: number) {
    if (length > this.length || length < 0) throw new RangeError('Invalid byte count');
    let start = this.#offset;
    for (let i = this.#head, remaining = length; remaining; i++) {
      const chunk = this.#chunks[i]!;
      const size = getLength.call(chunk);
      const count = Math.min(size - start, remaining);
      if (count <= 0) throw new RangeError('Buffered chunk changed size');
      if (count === size) Uint8Array.prototype.set.call(buffer, chunk, offset);
      else if (chunk.copy(buffer, offset, start, start + count) !== count)
        throw new RangeError('Incomplete buffer copy');
      start = 0;
      offset += count;
      remaining -= count;
    }
    return length;
  }

  // Unconsumed data in this chunk starts at headOffset.
  get headChunk(): Buffer {
    return this.#chunks[this.#head] ?? EMPTY;
  }

  get headOffset(): number {
    return this.#offset;
  }

  take(length = this.length) {
    const result = this.peek(length);
    this.discard(length);
    return result;
  }

  discard(length: number) {
    if (length > this.length || length < 0) throw new RangeError('Invalid byte count');
    if (length === this.length) return this.clear();
    this.length -= length;
    while (length) {
      const available = this.#chunks[this.#head]!.length - this.#offset;
      if (length < available) {
        this.#offset += length;
        break;
      }
      length -= available;
      this.#chunks[this.#head++] = undefined;
      this.#offset = 0;
    }
    if (this.#head >= 64 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
    }
  }

  clear() {
    this.#chunks = [];
    this.#head = 0;
    this.#offset = 0;
    this.length = 0;
  }
}

class DelimiterMatcher {
  #prefix: Uint32Array;
  declare delimiter: Buffer;
  #matched = 0;

  get pendingBytes() {
    return this.#matched;
  }

  constructor(delimiter: string | Buffer | number[] | undefined) {
    if (delimiter === undefined) throw new TypeError('delimiter is required');
    this.delimiter = Buffer.from(delimiter);
    if (!this.delimiter.length) throw new TypeError('delimiter must not be empty');
    this.#prefix = new Uint32Array(this.delimiter.length);
    for (let i = 1, matched = 0; i < this.delimiter.length; i++) {
      while (matched && this.delimiter[i] !== this.delimiter[matched]) matched = this.#prefix[matched - 1];
      if (this.delimiter[i] === this.delimiter[matched]) matched++;
      this.#prefix[i] = matched;
    }
  }

  #advance(byte: number) {
    while (this.#matched && byte !== this.delimiter[this.#matched]) this.#matched = this.#prefix[this.#matched - 1];
    if (byte === this.delimiter[this.#matched]) this.#matched++;
    if (this.#matched !== this.delimiter.length) return false;
    this.#matched = 0;
    return true;
  }

  // Return the end of the next delimiter, retaining only a partial prefix.
  find(chunk: Buffer, offset = 0) {
    if (this.delimiter.length === 1) {
      const index = chunk.indexOf(this.delimiter[0], offset);
      return index === -1 ? -1 : index + 1;
    }
    while (offset < chunk.length && this.#matched) {
      if (this.#advance(chunk[offset++])) return offset;
    }
    if (offset === chunk.length) return -1;
    const found = chunk.indexOf(this.delimiter, offset);
    if (found !== -1) return found + this.delimiter.length;
    // Buffer.indexOf handled complete matches; only the suffix can span chunks.
    for (let i = Math.max(offset, chunk.length - this.delimiter.length + 1); i < chunk.length; i++) {
      this.#advance(chunk[i]);
    }
    return -1;
  }
}

function integer(value: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new TypeError(`Invalid ${name}`);
  return value;
}

function frameTooLarge() {
  return Object.assign(new RangeError('Frame exceeds maxFrameLength'), { code: 'ERR_SERIALPORT_FRAME_TOO_LARGE' });
}

export { ByteQueue, DelimiterMatcher, integer, frameTooLarge };
