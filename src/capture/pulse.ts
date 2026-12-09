import { timingSafeEqual } from 'node:crypto';
import { DeskError, MAX_FRAME, integer, key, sha } from '../value.js';
import { Reader, Writer } from './reader.js';

export const RATE = 8000;
export const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
export const MAX_BLOCK_SAMPLES = 4096;
export const MAX_BLOCKS = 4096;

const SIGNATURE = Buffer.from('PUL1');
const HASH_BYTES = 32;
const PCM = 0;
const DELTA = 1;

export type Track = 'mic' | 'bed';

export interface BlockInput {
  track: Track;
  start: number;
  samples: Int16Array;
  encoding: 'pcm' | 'delta';
}

export interface CaptureInput {
  show: string;
  device: string;
  take: string;
  revision: number;
  blocks: readonly BlockInput[];
}

export interface Block extends BlockInput {
  end: number;
  digest: string;
  ordinal: number;
  offset: number;
  recordBytes: number;
}

export interface Capture extends Omit<CaptureInput, 'blocks'> {
  rate: number;
  blocks: readonly Block[];
  fingerprint: string;
  byteCount: number;
}

function digest(bytes: Buffer): Buffer {
  return Buffer.from(sha(bytes), 'hex');
}

function signedDeltas(samples: Int16Array): Buffer {
  const head = Buffer.allocUnsafe(2);
  head.writeInt16LE(samples[0]!);
  const tail = Buffer.allocUnsafe((samples.length - 1) * 3);
  let size = 0;
  for (let i = 1; i < samples.length; i++) {
    const difference = samples[i]! - samples[i - 1]!;
    let bits = (difference << 1) ^ (difference >> 31);
    do {
      const value = bits & 127;
      bits >>>= 7;
      tail[size++] = value | (bits ? 128 : 0);
    } while (bits);
  }
  return Buffer.concat([head, tail.subarray(0, size)]);
}

function pcm(samples: Int16Array): Buffer {
  const bytes = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    bytes.writeInt16LE(samples[i]!, i * 2);
  }
  return bytes;
}

function readSamples(bytes: Buffer, length: number, encoding: number, offset: number): Int16Array {
  const input = new Reader(bytes, offset);
  if (encoding === PCM && bytes.length !== length * 2) {
    input.fail('invalid PCM byte count');
  }
  if (encoding === DELTA && (bytes.length < length + 1 || bytes.length > length * 3 - 1)) {
    input.fail('invalid delta byte count');
  }
  if (encoding !== PCM && encoding !== DELTA) input.fail('unsupported sample representation');
  const samples = new Int16Array(length);
  samples[0] = input.int16();
  for (let i = 1; i < length; i++) {
    const next = encoding === PCM ? input.int16() : samples[i - 1]! + input.delta();
    if (next > 32767 || next < -32768) input.fail('sample outside signed PCM');
    samples[i] = next;
  }
  input.end('sample block');
  return samples;
}

function writeBlock(block: BlockInput): Buffer {
  if (block.track !== 'mic' && block.track !== 'bed') {
    throw new DeskError('input', 'unknown track code');
  }
  if (block.encoding !== 'pcm' && block.encoding !== 'delta') {
    throw new DeskError('input', 'unknown sample representation');
  }
  if (!(block.samples instanceof Int16Array)) {
    throw new DeskError('input', 'samples must be a signed 16-bit array');
  }
  const count = integer(block.samples.length, 'samples', 1, MAX_BLOCK_SAMPLES);
  const start = integer(block.start, 'sample start', 0, MAX_FRAME - count);
  const payload = block.encoding === 'delta' ? signedDeltas(block.samples) : pcm(block.samples);
  const out = new Writer();
  out.u8(block.track === 'mic' ? 0 : 1);
  out.u8(block.encoding === 'delta' ? DELTA : PCM);
  out.u32(start);
  out.u16(count);
  out.u16(payload.length);
  out.chunk(payload);
  return out.finish();
}

export interface DecodedBlock {
  block: Block;
  coding: number;
  payload: Buffer;
  payloadOffset: number;
}

export function decodeBlockRecord(body: Buffer, ordinal: number, startOfBlock: number): DecodedBlock {
  const input = new Reader(body.subarray(startOfBlock));
  const channel = input.u8();
  if (channel !== 0 && channel !== 1) input.fail('unknown track code');
  const coding = input.u8();
  const start = input.u32();
  const count = input.u16();
  if (count === 0 || count > MAX_BLOCK_SAMPLES || start + count > MAX_FRAME) {
    input.fail('invalid sample interval');
  }
  const length = input.u16();
  if (length < 2 || length > MAX_BLOCK_SAMPLES * 3) input.fail('invalid block payload length');
  const payloadOffset = input.offset;
  const payload = input.chunk(length);
  const protectedBytes = body.subarray(startOfBlock, startOfBlock + input.offset);
  const stored = input.chunk(HASH_BYTES);
  if (!timingSafeEqual(digest(protectedBytes), stored)) input.fail('block digest mismatch');
  return {
    block: {
      track: channel === 0 ? 'mic' : 'bed',
      encoding: coding === DELTA ? 'delta' : 'pcm',
      start,
      end: start + count,
      samples: readSamples(payload, count, coding, startOfBlock + payloadOffset),
      digest: stored.toString('hex'),
      ordinal,
      offset: startOfBlock,
      recordBytes: input.offset,
    },
    coding,
    payload,
    payloadOffset: startOfBlock + payloadOffset,
  };
}

function readBlock(input: Reader, ordinal: number, source: Buffer): Block {
  const startOfBlock = input.offset;
  const channel = input.u8();
  if (channel !== 0 && channel !== 1) input.fail('unknown track code');
  const coding = input.u8();
  const start = input.u32();
  const count = input.u16();
  if (count === 0 || count > MAX_BLOCK_SAMPLES || start + count > MAX_FRAME) {
    input.fail('invalid sample interval');
  }
  const length = input.u16();
  if (length < 2 || length > MAX_BLOCK_SAMPLES * 3) input.fail('invalid block payload length');
  const payloadOffset = input.offset;
  const payload = input.chunk(length);
  const protectedBytes = source.subarray(startOfBlock, input.offset);
  const stored = input.chunk(HASH_BYTES);
  if (!timingSafeEqual(digest(protectedBytes), stored)) input.fail('block digest mismatch');
  return {
    track: channel === 0 ? 'mic' : 'bed',
    encoding: coding === DELTA ? 'delta' : 'pcm',
    start,
    end: start + count,
    samples: readSamples(payload, count, coding, payloadOffset),
    digest: stored.toString('hex'),
    ordinal,
    offset: startOfBlock,
    recordBytes: input.offset - startOfBlock,
  };
}

export function encodeCapture(capture: CaptureInput): Buffer {
  const out = new Writer();
  out.chunk(SIGNATURE);
  out.u16(RATE);
  out.identifier(key(capture.show, 'show'));
  out.identifier(key(capture.device, 'device'));
  out.identifier(key(capture.take, 'take'));
  out.u16(integer(capture.revision, 'revision', 1, 65535));
  out.u16(integer(capture.blocks.length, 'blocks', 1, MAX_BLOCKS));
  let total = SIGNATURE.length + 6 + capture.show.length + capture.device.length + capture.take.length + 3;
  for (const block of capture.blocks) {
    const bytes = writeBlock(block);
    total += bytes.length + HASH_BYTES;
    if (total + HASH_BYTES > MAX_CAPTURE_BYTES) {
      throw new DeskError('budget', 'capture exceeds the byte budget');
    }
    out.chunk(bytes);
    out.chunk(digest(bytes));
  }
  const bytes = out.finish();
  return Buffer.concat([bytes, digest(bytes)]);
}

export interface BlockLocator {
  offset: number;
  recordBytes: number;
  payloadLength: number;
}

export interface CaptureHeader {
  show: string;
  device: string;
  take: string;
  revision: number;
  rate: number;
  blocks: BlockLocator[];
  bodyBytes: number;
}

export function readCaptureHeader(bytes: Buffer): CaptureHeader {
  if (bytes.length <= HASH_BYTES) throw new DeskError('format', 'missing capture body', 0);
  const body = bytes.subarray(0, -HASH_BYTES);
  const input = new Reader(body);
  if (!input.chunk(4).equals(SIGNATURE)) input.fail('unknown capture signature');
  const rate = input.u16();
  if (rate !== RATE) input.fail('unsupported sample rate');
  const show = input.identifier('show');
  const device = input.identifier('device');
  const take = input.identifier('take');
  const revision = input.u16();
  if (!revision) input.fail('revision zero is reserved');
  const count = input.u16();
  if (!count || count > MAX_BLOCKS || count * 44 > input.remaining) input.fail('impossible block count');
  const blocks: BlockLocator[] = [];
  for (let ordinal = 0; ordinal < count; ordinal++) {
    const offset = input.offset;
    input.advance(2);
    const start = input.u32();
    const sampleCount = input.u16();
    if (sampleCount === 0 || sampleCount > MAX_BLOCK_SAMPLES || start + sampleCount > MAX_FRAME) {
      input.fail('invalid sample interval');
    }
    const payloadLength = input.u16();
    if (payloadLength < 2 || payloadLength > MAX_BLOCK_SAMPLES * 3) input.fail('invalid block payload length');
    const recordBytes = 10 + payloadLength + HASH_BYTES;
    input.advance(payloadLength + HASH_BYTES);
    blocks.push({offset, recordBytes, payloadLength});
  }
  input.end('capture');
  return {show, device, take, revision, rate, blocks, bodyBytes: body.length};
}

export function decodeCapture(bytes: Buffer): Capture {
  if (bytes.length > MAX_CAPTURE_BYTES) throw new DeskError('budget', 'capture exceeds the byte budget');
  if (bytes.length <= HASH_BYTES) throw new DeskError('format', 'missing capture body', 0);
  const body = bytes.subarray(0, -HASH_BYTES);
  const checksum = bytes.subarray(-HASH_BYTES);
  if (!timingSafeEqual(digest(body), checksum)) {
    throw new DeskError('format', 'capture digest mismatch', body.length);
  }
  const input = new Reader(body);
  if (!input.chunk(4).equals(SIGNATURE)) input.fail('unknown capture signature');
  const rate = input.u16();
  if (rate !== RATE) input.fail('unsupported sample rate');
  const show = input.identifier('show');
  const device = input.identifier('device');
  const take = input.identifier('take');
  const revision = input.u16();
  if (!revision) input.fail('revision zero is reserved');
  const count = input.u16();
  if (!count || count > MAX_BLOCKS || count * 44 > input.remaining) input.fail('impossible block count');
  const blocks: Block[] = [];
  let frames = 0;
  for (let ordinal = 0; ordinal < count; ordinal++) {
    const block = readBlock(input, ordinal, body);
    frames += block.samples.length;
    if (frames > MAX_FRAME * 2) throw new DeskError('budget', 'too many decoded samples', input.offset);
    blocks.push(block);
  }
  input.end('capture');
  return {show, device, take, revision, rate, blocks, fingerprint: sha(bytes), byteCount: bytes.length};
}
