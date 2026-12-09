import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { DeskError } from '../value.js';
import { MEDIUM_READ_BUDGET } from './catalog.js';

export interface RecordWindow {
  offset: number;
  recordBytes: number;
}

/**
 * A counting, random-access view onto one original capture medium.
 * Every byte fetched from the medium is charged against the session
 * budget so a single request can never read more than the promised cap.
 */
export class Medium {
  private handle: Awaited<ReturnType<typeof open>> | null = null;
  private charged = 0;

  constructor(readonly location: string, private readonly expectedSize: number,
              private readonly budget: number = MEDIUM_READ_BUDGET) {}

  get bytesRead(): number {
    return this.charged;
  }

  private async connect() {
    if (this.handle) return this.handle;
    let handle;
    try {
      handle = await open(this.location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new DeskError('io', `capture medium is no longer at ${this.location}`);
      }
      throw error;
    }
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      throw new DeskError('io', 'capture location is not a regular file');
    }
    if (stat.size !== this.expectedSize) {
      await handle.close();
      throw new DeskError('conflict', 'capture medium has a different length than the archived original');
    }
    this.handle = handle;
    return handle;
  }

  async readRecord(window: RecordWindow): Promise<Buffer> {
    const end = window.offset + window.recordBytes;
    if (window.offset < 0 || end > this.expectedSize) {
      throw new DeskError('receipt', 'block window lies outside the archived capture');
    }
    const nextCharge = this.charged + window.recordBytes;
    if (nextCharge > this.budget) {
      throw new DeskError('budget', `medium read would exceed the ${this.budget}-byte session budget`);
    }
    const handle = await this.connect();
    const result = Buffer.allocUnsafe(window.recordBytes);
    let cursor = 0;
    while (cursor < result.length) {
      const read = await handle.read(result, cursor, result.length - cursor, window.offset + cursor);
      if (!read.bytesRead) throw new DeskError('conflict', 'capture medium shortened while reading');
      cursor += read.bytesRead;
    }
    this.charged = nextCharge;
    return result;
  }

  async close(): Promise<void> {
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}
