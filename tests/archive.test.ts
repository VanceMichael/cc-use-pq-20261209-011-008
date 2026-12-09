import assert from 'node:assert/strict';
import {
  mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  authority, block, capture, request, rights, solo, soloRequest, stage,
} from '../examples/sample.js';
import { command } from '../src/main.js';
import { ArchiveDesk } from '../src/archive/desk.js';
import { intake, loadCatalog, locate, migrate } from '../src/archive/intake.js';
import { archiveDeliver, archiveIssue, reverify } from '../src/archive/release.js';
import { encodeCapture } from '../src/capture/pulse.js';
import { MEDIUM_READ_BUDGET } from '../src/archive/catalog.js';
import { readReceiptFolder } from '../src/release/store.js';
import { canonical, sha } from '../src/value.js';

async function scratch(t: {after(fn: () => Promise<void>): void}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'archive-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

function caseJson(program = stage, grants = rights()) {
  return {program, rights: grants, captures: []};
}

async function seed(t: {after(fn: () => Promise<void>): void}, wires: Buffer[]) {
  const root = await scratch(t);
  const archive = join(root, 'archive');
  const store = join(root, 'store');
  const media = join(root, 'media');
  await mkdir(media, {recursive: true});
  const paths: string[] = [];
  for (let i = 0; i < wires.length; i++) {
    const path = join(media, `take-${i}.pul`);
    await writeFile(path, wires[i]!);
    paths.push(path);
  }
  const result = await intake(archive, stage, rights(), paths);
  return {root, archive, store, media, paths, result};
}

test('intake fully verifies captures and seals a self-checking catalog', async t => {
  const {archive, result, paths} = await seed(t, [capture(), solo()]);
  assert.equal(result.verified.length, 2);
  const catalog = await loadCatalog(archive);
  assert.equal(catalog.uid, result.uid);
  assert.equal(catalog.entries.length, 2);
  assert.ok(catalog.entries.every(entry => entry.blocks.every(b => b.recordBytes > 42)));

  const damaged = Buffer.from(await readFile(paths[0]!));
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  const damagedPath = join(archive, '..', 'damaged.pul');
  await writeFile(damagedPath, damaged);
  await assert.rejects(
    intake(join(archive, '..', 'retry'), stage, rights(), [damagedPath]),
    /capture digest mismatch/);
});

test('a normal archive request reads only its evidence blocks, well under 512 KiB', async t => {
  const {archive} = await seed(t, [capture(), solo()]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  const result = await desk.assess(request());
  assert.equal(result.assessment.decision.accepted, true);
  const touched = result.assessment.decision.evidence.flatMap(e => e.proofs);
  const expected = touched.reduce((sum, proof) => {
    const entry = desk.catalog.entries.find(e => e.fingerprint === proof.capture)!;
    const block = entry.blocks.find(b => b.ordinal === proof.ordinal)!;
    return sum + block.recordBytes;
  }, 0);
  assert.equal(result.mediumReads, expected);
  assert.ok(result.mediumReads <= 256 * 1024);
  assert.ok(result.mediumReads < MEDIUM_READ_BUDGET);
  assert.deepEqual(result.assessment.samples!.length, request().end - request().start);
});

test('archive delivery reproduces the same receipt as the full-desk path', async t => {
  const {archive, store} = await seed(t, [capture(), solo()]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  const served = await archiveIssue(desk, request());
  assert.ok(served.package);
  const kept = await archiveDeliver(desk, request(), store);
  assert.ok(!('denied' in kept));
  const folder = join(store, served.package!.receipt.uid);
  const {receiptBytes, wav} = await readReceiptFolder(folder);
  const report = await reverify(new ArchiveDesk(await loadCatalog(archive)), receiptBytes, wav);
  assert.equal(report.replayable, true);
  assert.equal(report.sourceConfirmed, true);
  assert.deepEqual(report.receipt.permissions, ['duet-radio']);
  assert.ok(report.mediumReads <= 256 * 1024);
});

test('migration to a new medium updates locations without re-intaking content', async t => {
  const {root, archive, media, paths} = await seed(t, [capture(), solo()]);
  const newMedia = join(root, 'moved');
  await mkdir(newMedia);
  const moved: string[] = [];
  for (const path of paths) {
    const target = join(newMedia, path.split('/').pop()!);
    await rename(path, target);
    moved.push(target);
  }
  const before = await loadCatalog(archive);
  const migration = await migrate(archive, newMedia);
  assert.equal(migration.relocated.length, 2);
  assert.deepEqual(migration.stillMissing, []);
  const after = await loadCatalog(archive);
  assert.notEqual(after.uid, before.uid);
  assert.deepEqual(after.entries.map(e => e.location).sort(), moved.sort());

  const desk = new ArchiveDesk(after);
  const result = await desk.assess(request());
  assert.equal(result.assessment.decision.accepted, true);

  const fingerprint = after.entries[0]!.fingerprint;
  const explicit = join(root, 'single.pul');
  await writeFile(explicit, await readFile(moved[0]!));
  const one = await locate(archive, fingerprint, explicit);
  assert.equal(one.relocated[0]?.location, explicit);
});

test('same-numbered different-content material is refused only inside the differing range', async t => {
  const original = capture();
  // Same take/device/revision, same file length, different mic content.
  const variant = encodeCapture({
    show: 'night', device: 'desk-a', take: 'duet-take', revision: 1,
    blocks: [
      block('bed', 1200, 400, 700, 'pcm'),
      block('mic', 800, 400, 2800),
      block('mic', 1200, 400, 999),
      block('bed', 800, 400, 900),
    ],
  });
  assert.notEqual(sha(original), sha(variant));
  assert.equal(original.length, variant.length);
  const {archive} = await seed(t, [original, variant]);
  const catalog = await loadCatalog(archive);
  assert.equal(catalog.entries.length, 2);
  const desk = new ArchiveDesk(catalog);

  const clashing = await desk.assess(request({start: 1200, end: 1600}));
  assert.equal(clashing.assessment.decision.accepted, false);
  assert.deepEqual(clashing.assessment.decision.reasons, ['capture-conflict']);
  assert.equal(clashing.mediumReads, 0);

  // A range both files cover identically (first mic block and bed blocks match).
  const untouched = await desk.assess(request({start: 800, end: 1200}));
  assert.equal(untouched.assessment.decision.accepted, true);
  assert.ok(untouched.mediumReads > 0);
});

test('a damaged evidence block fails only its range; other ranges still verify', async t => {
  const {archive, store, paths} = await seed(t, [capture(), solo()]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  const served = await archiveDeliver(desk, request(), store);
  assert.ok(!('denied' in served));
  const wire = Buffer.from(await readFile(paths[0]!));
  // Locate the second mic block (ordinal 2: mic 1200..1600) by scanning the header.
  const catalog = await loadCatalog(archive);
  const entry = catalog.entries.find(e => e.take === 'duet-take')!;
  const target = entry.blocks.find(b => b.track === 'mic' && b.start === 1200)!;
  wire[target.offset + 12] = wire[target.offset + 12]! ^ 0xff;
  await writeFile(paths[0]!, wire);

  const damagedDesk = new ArchiveDesk(await loadCatalog(archive));
  const hit = await damagedDesk.assess(request({start: 1200, end: 1600}));
  assert.equal(hit.assessment.decision.accepted, false);
  assert.ok(hit.assessment.decision.reasons.includes('mic-block-damaged'));
  assert.equal(hit.damaged.length, 1);
  assert.deepEqual([hit.damaged[0]!.start, hit.damaged[0]!.end], [1200, 1600]);

  const safe = await damagedDesk.assess(request({start: 800, end: 1200}));
  assert.equal(safe.assessment.decision.accepted, true);

  // Old receipts remain inspectable, and source replay reports the local failure.
  const folder = join(store, served.receipt);
  const {receiptBytes, wav} = await readReceiptFolder(folder);
  const report = await reverify(damagedDesk, receiptBytes, wav);
  assert.equal(report.replayable, false);
  assert.ok(report.failure?.includes('mic-block-damaged'));
  assert.equal(report.damaged[0]?.ordinal, target.ordinal);
});

test('the independent solo range in the same archive still verifies after duet damage', async t => {
  const {archive, store, paths} = await seed(t, [capture(), solo()]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  const soloOutcome = await archiveDeliver(desk, soloRequest(), store);
  assert.ok(!('denied' in soloOutcome));

  const wire = Buffer.from(await readFile(paths[0]!));
  const catalog = await loadCatalog(archive);
  const entry = catalog.entries.find(e => e.take === 'duet-take')!;
  const target = entry.blocks[0]!;
  wire[target.offset + 12] = wire[target.offset + 12]! ^ 0xff;
  await writeFile(paths[0]!, wire);

  const after = new ArchiveDesk(await loadCatalog(archive));
  const replay = await after.assess(soloRequest());
  assert.equal(replay.assessment.decision.accepted, true);
  const folder = join(store, soloOutcome.receipt);
  const {receiptBytes, wav} = await readReceiptFolder(folder);
  const report = await reverify(after, receiptBytes, wav);
  assert.equal(report.replayable, true);
  assert.deepEqual(report.damaged, []);
});

test('a capture whose medium went missing is reported at read time, not silently swapped', async t => {
  const {root, archive, media, paths} = await seed(t, [capture()]);
  const gone = join(root, 'elsewhere');
  await mkdir(gone);
  await rename(paths[0]!, join(gone, 'take.pul'));
  const migration = await migrate(archive, media);
  assert.deepEqual(migration.stillMissing.length, 1);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  await assert.rejects(desk.assess(request()), /no current location/);
  const found = await migrate(archive, gone);
  assert.equal(found.relocated.length, 1);
  const again = new ArchiveDesk(await loadCatalog(archive));
  assert.equal((await again.assess(request())).assessment.decision.accepted, true);
});

test('requests above the block budget are refused before touching the medium', async t => {
  const {archive} = await seed(t, [capture()]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  // Force the catalog block record sizes past the guaranteed tier by stubbing
  // the sealed catalog with inflated recordBytes on the only blocks.
  const inflated = structuredClone(desk.catalog);
  for (const entry of inflated.entries) {
    for (const block of entry.blocks) block.recordBytes = 200 * 1024;
  }
  const big = new ArchiveDesk(inflated);
  await assert.rejects(big.assess(request()), /guaranteed budget/);
});

test('CLI archive commands wire intake, review, deliver and reverify end to end', async t => {
  const root = await scratch(t);
  const archive = join(root, 'archive');
  const store = join(root, 'store');
  const media = join(root, 'media');
  await mkdir(media, {recursive: true});
  const wirePath = join(media, 'take.pul');
  await writeFile(wirePath, capture());
  const caseFile = join(root, 'case.json');
  await writeFile(caseFile, JSON.stringify(caseJson()));
  const requestFile = join(root, 'request.json');
  await writeFile(requestFile, JSON.stringify(request()));

  const intakeResult = await command('intake', [archive, caseFile, wirePath]);
  assert.equal((intakeResult.data as {verified: unknown[]}).verified.length, 1);

  const review = await command('review', [archive, requestFile]);
  assert.equal(review.denied, false);
  assert.ok((review.data as {mediumReads: number}).mediumReads > 0);

  const delivery = await command('deliver', [archive, requestFile, store]);
  const directory = (delivery.data as {directory: string}).directory;
  const verify = await command('verify', [directory, archive]);
  assert.equal((verify.data as {replayable: boolean}).replayable, true);

  // Legacy case path still works unchanged.
  await writeFile(caseFile, JSON.stringify({...caseJson(), captures: ['media/take.pul']}));
  const legacy = await command('review', [caseFile, requestFile]);
  assert.equal(legacy.denied, false);
  assert.deepEqual((await readdir(store)).length, 1);
});

test('a hold ruling in the confirmed archive still blocks delivery and lists permissions', async t => {
  const root = await scratch(t);
  const archive = join(root, 'archive');
  const media = join(root, 'media');
  await mkdir(media, {recursive: true});
  const wirePath = join(media, 'take.pul');
  await writeFile(wirePath, capture());
  const held = rights([
    ...rights().rulings,
    authority({id: 'freeze', ruling: 'hold', start: 900, end: 1000}),
  ]);
  await intake(archive, stage, held, [wirePath]);
  const desk = new ArchiveDesk(await loadCatalog(archive));
  const result = await desk.assess(request());
  assert.equal(result.assessment.decision.accepted, false);
  assert.deepEqual(result.assessment.decision.reasons, ['use-held']);
  assert.deepEqual(result.assessment.decision.use.holds, ['freeze']);
  const served = await archiveIssue(desk, request());
  assert.ok(served.denial);
  assert.equal(canonical(served.denial!.decision.use.held), canonical([{start: 900, end: 1000}]));
});
