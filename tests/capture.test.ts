import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { block, capture, solo } from '../examples/sample.js';
import { Inventory, takeSlice } from '../src/capture/inventory.js';
import { decodeCapture, encodeCapture, MAX_BLOCK_SAMPLES, MAX_CAPTURE_BYTES } from '../src/capture/pulse.js';
import { DeskError, MAX_FRAME } from '../src/value.js';

function hash(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

function reframe(body: Buffer): Buffer {
  return Buffer.concat([body, hash(body)]);
}

function firstBlock(wire: Buffer): number {
  let offset = 6;
  for (let i = 0; i < 3; i++) offset += 1 + wire[offset]!;
  return offset + 4;
}

function mutateBlock(wire: Buffer, apply: (buffer: Buffer, start: number) => void): Buffer {
  const content = Buffer.from(wire.subarray(0, -32));
  const start = firstBlock(content);
  const payloadEnd = start + 10 + content.readUInt16LE(start + 8);
  apply(content, start);
  hash(content.subarray(start, payloadEnd)).copy(content, payloadEnd);
  return reframe(content);
}

function format(message: RegExp) {
  return (error: unknown): boolean =>
    error instanceof DeskError && error.kind === 'format' && message.test(error.message) &&
    typeof error.offset === 'number' && error.offset >= 0;
}

test('int16 endpoint excursions survive both representations unambiguously', () => {
  const original = Int16Array.of(-32768, 32767, -32768, -1, 0, 127, -128, 8191);
  const delta = {track:'mic',start:1,samples:original,encoding:'delta'} as const;
  const pcm = {...delta, start:30, encoding:'pcm'} as const;
  const bytes = capture([delta, pcm]);
  const decoded = decodeCapture(bytes);
  assert.equal(decoded.rate, 8000);
  assert.equal(decoded.byteCount, bytes.length);
  assert.equal(decoded.fingerprint, hash(bytes).toString('hex'));
  assert.deepEqual(decoded.blocks[0]?.samples, original);
  assert.deepEqual(decoded.blocks[1]?.samples, original);
  assert.notEqual(decoded.blocks[0]?.digest, decoded.blocks[1]?.digest);
  assert.deepEqual(decoded.blocks.map(x => [x.start, x.end, x.ordinal]), [[1,9,0],[30,38,1]]);
  assert.ok(encodeCapture(decoded).equals(bytes));
});

test('forged framing is rejected with a bounded byte position', () => {
  const bytes = capture([block('mic', 10, 8, 80, 'pcm')]);
  const before = Buffer.from(bytes);
  const tail = Buffer.from(bytes);
  tail[tail.length-1] = 0;
  assert.throws(() => decodeCapture(tail), format(/capture digest/));
  const inconsistent = Buffer.from(bytes.subarray(0,-32));
  inconsistent[0] = 92;
  assert.throws(() => decodeCapture(reframe(inconsistent)), format(/signature/));
  inconsistent[0] = before[0]!;
  inconsistent.writeUInt16LE(8001, 4);
  assert.throws(() => decodeCapture(reframe(inconsistent)), format(/sample rate/));
  assert.ok(bytes.equals(before));
});

test('incorrectly framed text cannot be confused with a different show', () => {
  const bytes = capture([block('mic', 70, 8, 80)]);
  const body = Buffer.from(bytes.subarray(0, -32));
  const badUtf8 = Buffer.from(body);
  badUtf8[7] = 0xc0;
  const reserved = Buffer.from(body);
  reserved[7] = 46;
  const zero = Buffer.from(body);
  zero[6] = 0;
  assert.throws(() => decodeCapture(reframe(badUtf8)), format(/encoding/));
  assert.throws(() => decodeCapture(reframe(reserved)), format(/invalid show/));
  assert.throws(() => decodeCapture(reframe(zero)), format(/show length/));
  assert.equal(decodeCapture(bytes).show, 'night');
});

test('all proper prefixes are rejected even when cut bytes carry a fresh outer digest', () => {
  const body = capture([block('mic', 0, 6, 100),block('bed', 0, 4, 200)]).subarray(0,-32);
  for (let end = 0; end < body.length; end++) {
    const clip = reframe(body.subarray(0,end));
    assert.throws(() => decodeCapture(clip), format(/missing|truncated|impossible/), 'prefix ' + end);
  }
  assert.throws(() => decodeCapture(reframe(Buffer.concat([body, Buffer.from([0])]))), format(/unexpected bytes/));
  assert.equal(decodeCapture(reframe(body)).blocks.length, 2);
});

test('block checksum and arithmetic carry each have their own validation', () => {
  const a = capture([{track:'mic', start:0, samples:Int16Array.of(32767, 32766), encoding:'delta'}]);
  const body = Buffer.from(a.subarray(0,-32));
  const pos = firstBlock(body);
  body[pos + 10] = 100;
  assert.throws(() => decodeCapture(reframe(body)), format(/block digest/));
  const overflow = mutateBlock(a, (b, start) => { b[start + 12] = 2; });
  const unknown = mutateBlock(a, (b, start) => { b[start + 1] = 3; });
  assert.throws(() => decodeCapture(overflow), format(/outside signed PCM/));
  assert.throws(() => decodeCapture(unknown), format(/unsupported sample representation/));
  assert.equal(decodeCapture(a).blocks[0]?.samples[1], 32766);
});

test('delta decoder rejects noncanonical and unterminated encodings', () => {
  const source = capture([{track:'mic', start:20, samples:Int16Array.of(0,100,110),encoding:'delta'}]);
  const noncanonical = mutateBlock(source, (b, i) => { b[i + 12] = 128; b[i + 13] = 0; });
  const runaway = mutateBlock(source, (b, i) => {
    b[i + 12] = 128;
    b[i + 13] = 129;
    b[i + 14] = 130;
  });
  const long = mutateBlock(source, (b, i) => {
    b[i + 12] = 255;
    b[i + 13] = 255;
    b[i + 14] = 127;
  });
  assert.throws(() => decodeCapture(noncanonical), format(/noncanonical/));
  assert.throws(() => decodeCapture(runaway), format(/unterminated/));
  assert.throws(() => decodeCapture(long), format(/delta exceeds/));
  assert.deepEqual([...decodeCapture(source).blocks[0]!.samples], [0,100,110]);
});

test('a truthful checksum cannot make invalid dimensions or channels acceptable', () => {
  const source = capture([block('mic', 11, 5, 80,'pcm')]);
  const invalidChannel = mutateBlock(source, (b, i) => { b[i] = 6; });
  const invalidEnd = mutateBlock(source, (b, i) => { b.writeUInt32LE(MAX_FRAME - 4, i + 2); });
  const invalidSize = mutateBlock(source, (b, i) => { b.writeUInt16LE(4, i + 6); });
  const invalidLength = mutateBlock(source, (b, i) => { b.writeUInt16LE(20000, i + 8); });
  assert.throws(() => decodeCapture(invalidChannel), format(/track code/));
  assert.throws(() => decodeCapture(invalidEnd), format(/sample interval/));
  assert.throws(() => decodeCapture(invalidSize), format(/PCM byte count/));
  assert.throws(() => decodeCapture(invalidLength), format(/payload length/));
  assert.equal(decodeCapture(source).blocks[0]?.start, 11);
});

test('reserved revision and impossible counts fail before reading blocks', () => {
  const original = capture();
  const start = firstBlock(original);
  const zero = Buffer.from(original.subarray(0, -32));
  zero.writeUInt16LE(0, start - 4);
  const count = Buffer.from(original.subarray(0, -32));
  count.writeUInt16LE(4097, start - 2);
  assert.throws(() => decodeCapture(reframe(zero)), format(/revision zero/));
  assert.throws(() => decodeCapture(reframe(count)), format(/block count/));
  assert.throws(() => decodeCapture(Buffer.alloc(MAX_CAPTURE_BYTES + 1)), /byte budget/);
  assert.throws(() => capture([block('mic', 0, MAX_BLOCK_SAMPLES + 1, 100)]), /samples/);
});

test('decoded interval supports exactly the last frame without exceeding its boundary', () => {
  const wire = capture([block('bed', MAX_FRAME - 1, 1, 19)]);
  const [sample] = decodeCapture(wire).blocks;
  assert.equal(sample?.start, MAX_FRAME - 1);
  assert.equal(sample?.end, MAX_FRAME);
  assert.deepEqual([...sample!.samples], [19]);
  assert.throws(() => capture([block('bed', MAX_FRAME - 1, 2, 19)]), /sample start/);
  assert.throws(() => capture([], {revision:1}), /blocks/);
  assert.throws(() => capture(undefined, {device:'Desk-A'}), /identifier/);
});

test('take assembly sorts temporal coverage and retains the actual block ordinals', () => {
  const a = block('mic', 50, 20, 900);
  const b = block('mic', 70, 20, 700);
  const wire = capture([b, a, a]);
  const inventory = new Inventory('night', [wire, wire, solo()]);
  assert.equal(inventory.summary().length, 2);
  const take = inventory.get('duet-take', 'desk-a', 1)!;
  const result = takeSlice(take, 'mic', {start:65,end:75});
  assert.ok(result.ok);
  assert.deepEqual([...result.slice.samples], [-900,-900,-900,-900,-900,700,700,700,700,700]);
  assert.deepEqual(result.slice.proofs.map(x => [x.start,x.end,x.ordinal]), [[65,70,1],[70,75,0]]);
  assert.equal(result.slice.proofs.every(x => x.capture === take.capture), true);
  assert.equal(inventory.get('duet-take', 'desk-a', 2), undefined);
});

test('gaps and overlapping coverage coexist without successful sample output', () => {
  const wire = capture([block('mic',50,20,100), block('mic',55,5,200), block('mic',75,15,100)]);
  const inventory = new Inventory('night',[wire]);
  const take = inventory.get('duet-take','desk-a',1)!;
  const failed = takeSlice(take,'mic',{start:40,end:95});
  assert.deepEqual(failed, {
    ok:false,
    gaps:[{start:40,end:50},{start:70,end:75},{start:90,end:95}],
    conflicts:[{start:55,end:60}],
  });
  assert.deepEqual(takeSlice(take,'bed',{start:50,end:51}), {
    ok:false,gaps:[{start:50,end:51}],conflicts:[],
  });
  assert.equal(takeSlice(take,'mic',{start:60,end:70}).ok, true);
});

test('same logical take may have new revisions but never quietly accept conflicting bytes', () => {
  const a = capture();
  const revised = capture([block('mic', 800, 800, 300)], {revision:2});
  assert.equal(new Inventory('night', [a, revised]).summary().length, 2);
  assert.throws(() => new Inventory('night', [a, capture([block('mic',800,800,300)])]), /two capture files/);
  const alteredShow = capture(undefined, {show:'other-night'});
  assert.throws(() => new Inventory('night', [a, alteredShow]), /another show/);
  assert.throws(() => new Inventory('night', Array(25).fill(a)), /too many capture files/);
});
