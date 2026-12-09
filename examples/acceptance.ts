import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk, compareDecisions } from '../src/stage/desk.js';
import { reviewSlate } from '../src/stage/slate.js';
import { auditStore, readPackage, retain } from '../src/release/store.js';
import { issue } from '../src/release/receipt.js';
import { authority, block, capture, request, rights, solo, soloRequest, stage } from './sample.js';

const sound = capture();
const voice = solo();
const approved = new Desk(stage, rights(), [sound, voice]);
const overload = capture([block('mic', 800, 800, 23000), block('bed', 800, 800, 10000)]);
const louder = new Desk(stage, rights(), [overload, voice]);
const requestA = request();
const requestB = soloRequest();
const first = approved.assess(requestA).decision;
const second = louder.assess(requestA).decision;
assert.equal(first.accepted, true);
assert.equal(second.accepted, false);
assert.ok(second.reasons.includes('output-clipped'));
assert.equal(compareDecisions(first, second).captureChanged, true);

const narrowed = new Desk(stage, rights([
  ...rights().rulings,
  authority({id:'duet-hold',ruling:'hold',start:1150,end:1250}),
]), [sound, voice]);
const summary = reviewSlate(narrowed, {id:'morning',requests:[requestA, requestB]});
assert.equal(summary.accepted, 1);
assert.equal(summary.items[0]?.reasons[0], 'use-held');
assert.equal(summary.items[1]?.accepted, true);

const release = issue(approved, requestA);
assert.ok('receipt' in release);
const root = await mkdtemp(join(tmpdir(), 'stage-evidence-'));
try {
  const a = await retain(root, release);
  assert.equal(a.status, 'written');
  assert.equal((await retain(root, release)).status, 'retained');
  const receipt = await readPackage(a.directory, approved);
  assert.deepEqual(receipt, release.receipt);
  assert.deepEqual((await auditStore(root)).verified, [receipt.uid]);

  const damaged = Buffer.from(sound);
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  assert.throws(() => new Desk(stage, rights(), [damaged, voice]), /capture digest mismatch/);
  assert.equal((await readPackage(a.directory)).uid, receipt.uid);
  console.log(JSON.stringify({
    show: stage.id,
    clean: first.output,
    overloaded: second.reasons,
    narrowed: summary.items.map(item => [item.id, item.accepted]),
    verified: receipt.uid,
  }, null, 2));
} finally {
  await rm(root, {recursive: true, force: true});
}
