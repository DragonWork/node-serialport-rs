// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { types } from 'node:util';

const { isSharedArrayBuffer } = types;
const localStores = new WeakSet();
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const getBackingStore = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const getByteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
export const getLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')!.get!;

// Buffer.subarray on Node 22 can read a shadowed length again.
export function writeSlice(buffer: Buffer, offset: number, length: number): Buffer {
  if (offset + length > getLength.call(buffer)) throw new RangeError('Write buffer changed size');
  return Buffer.from(getBackingStore.call(buffer), getByteOffset.call(buffer) + offset, length);
}

// N-API sees the intrinsic view length even if JavaScript shadows .length.
export function writeView(buffer: Buffer, length: number): Buffer {
  const actual = getLength.call(buffer);
  if (length === actual) return buffer;
  if (!Number.isSafeInteger(length) || length < 0 || length > actual) throw new RangeError('Invalid write length');
  return writeSlice(buffer, 0, length);
}

// Copy the validated view without invoking the caller's length or valueOf again.
export function snapshot(buffer: Buffer): Buffer {
  const copy = Buffer.allocUnsafe(getLength.call(buffer));
  copy.set(buffer);
  return copy;
}

// Rust borrows and multi-pass parsers need bytes that other JS threads cannot change.
export function localBuffer(buffer: Buffer): Buffer {
  const store = getBackingStore.call(buffer);
  if (!localStores.has(store)) {
    if (isSharedArrayBuffer(store)) return snapshot(buffer);
    localStores.add(store);
  }
  return buffer;
}
