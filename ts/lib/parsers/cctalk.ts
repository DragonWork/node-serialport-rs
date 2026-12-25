// Copyright 2026 DragonWork
// SPDX-License-Identifier: Apache-2.0

'use strict';

import { Transform, type TransformCallback } from 'node:stream';
import { ByteQueue } from './bytes';

class CCTalkParser extends Transform {
  #bytes = new ByteQueue();
  #length = 0;
  #last = 0;
  declare maxDelayBetweenBytesMs: number;

  constructor(maxDelayBetweenBytesMs = 50) {
    super();
    this.maxDelayBetweenBytesMs = maxDelayBetweenBytesMs;
  }

  _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback) {
    if (this.maxDelayBetweenBytesMs > 0) {
      const now = performance.now();
      if (now - this.#last > this.maxDelayBetweenBytesMs) {
        this.#bytes.clear();
        this.#length = 0;
      }
      this.#last = now;
    }
    this.#bytes.append(chunk);
    while (this.#bytes.length >= 2) {
      this.#length ||= this.#bytes.peek(2)[1] + 5;
      if (this.#bytes.length < this.#length) break;
      this.push(this.#bytes.take(this.#length));
      this.#length = 0;
    }
    callback();
  }
}

export { CCTalkParser };
