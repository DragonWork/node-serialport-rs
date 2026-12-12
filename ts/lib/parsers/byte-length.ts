// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { Transform, type TransformCallback } from 'node:stream';
import type { ByteLengthOptions } from '../../public-api';
import { ByteQueue, integer } from './bytes';

class ByteLengthParser extends Transform {
  #bytes = new ByteQueue();
  declare length: number;

  constructor(options: Partial<ByteLengthOptions> = {}) {
    super(options);
    this.length = integer(options.length, 'length');
  }

  _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback) {
    if (this.#bytes.length) {
      this.#bytes.append(chunk);
      while (this.#bytes.length >= this.length) this.push(this.#bytes.take(this.length));
      return callback();
    }
    // Complete frames are already contiguous. Only queue the split tail.
    let offset = 0;
    while (offset + this.length <= chunk.length) {
      const end = offset + this.length;
      this.push(chunk.subarray(offset, end));
      offset = end;
    }
    if (offset < chunk.length) this.#bytes.append(offset ? chunk.subarray(offset) : chunk);
    callback();
  }

  _flush(callback: TransformCallback) {
    this.push(this.#bytes.take());
    callback();
  }
}

export { ByteLengthParser };
