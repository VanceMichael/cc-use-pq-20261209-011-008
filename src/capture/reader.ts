import { TextDecoder } from 'node:util';
import { DeskError } from '../value.js';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class Reader {
  private cursor = 0;

  constructor(private readonly bytes: Buffer, private readonly base = 0) {}

  get offset(): number {
    return this.base + this.cursor;
  }

  get remaining(): number {
    return this.bytes.length - this.cursor;
  }

  fail(message: string): never {
    throw new DeskError('format', message, this.offset);
  }

  chunk(size: number): Buffer {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) {
      this.fail('truncated capture field');
    }
    const result = this.bytes.subarray(this.cursor, this.cursor + size);
    this.cursor += size;
    return result;
  }

  advance(size: number): void {
    this.chunk(size);
  }

  u8(): number {
    return this.chunk(1)[0]!;
  }

  int16(): number {
    return this.chunk(2).readInt16LE();
  }

  u16(): number {
    return this.chunk(2).readUInt16LE();
  }

  u32(): number {
    return this.chunk(4).readUInt32LE();
  }

  identifier(label: string): string {
    const count = this.u8();
    if (count < 1 || count > 40) this.fail('invalid ' + label + ' length');
    const bytes = this.chunk(count);
    let name: string;
    try {
      name = utf8.decode(bytes);
    } catch {
      return this.fail('invalid ' + label + ' encoding');
    }
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) this.fail('invalid ' + label);
    return name;
  }

  delta(): number {
    let bits = 0;
    for (let index = 0; index < 3; index++) {
      const octet = this.u8();
      bits |= (octet & 127) << (7 * index);
      if ((octet & 128) !== 0) continue;
      if (index > 0 && (octet & 127) === 0) this.fail('noncanonical delta');
      if (bits > 131070) this.fail('delta exceeds signed 16-bit sample range');
      return (bits >>> 1) ^ -(bits & 1);
    }
    return this.fail('unterminated delta');
  }

  end(label: string): void {
    if (this.remaining !== 0) this.fail('unexpected bytes after ' + label);
  }
}

export class Writer {
  private readonly parts: Buffer[] = [];

  chunk(value: Buffer): void {
    this.parts.push(value);
  }

  u8(value: number): void {
    const out = Buffer.allocUnsafe(1);
    out.writeUInt8(value);
    this.parts.push(out);
  }

  int16(value: number): void {
    const out = Buffer.allocUnsafe(2);
    out.writeInt16LE(value);
    this.parts.push(out);
  }

  u16(value: number): void {
    const out = Buffer.allocUnsafe(2);
    out.writeUInt16LE(value);
    this.parts.push(out);
  }

  u32(value: number): void {
    const out = Buffer.allocUnsafe(4);
    out.writeUInt32LE(value);
    this.parts.push(out);
  }

  identifier(value: string): void {
    const bytes = Buffer.from(value);
    this.u8(bytes.length);
    this.chunk(bytes);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}
