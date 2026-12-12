// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { types } from 'node:util';

const { isSharedArrayBuffer } = types;
const localStores = new WeakSet();
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const getBackingStore = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
export const getLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')!.get!;

// Rust borrows and multi-pass parsers need bytes that other JS threads cannot change.
export function localBuffer(buffer: Buffer): Buffer {
  const store = getBackingStore.call(buffer);
  if (!localStores.has(store)) {
    if (isSharedArrayBuffer(store)) return Buffer.from(buffer);
    localStores.add(store);
  }
  return buffer;
}
