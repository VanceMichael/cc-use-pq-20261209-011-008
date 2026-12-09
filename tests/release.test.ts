import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { authority, block, capture, request, rights, solo, soloRequest, stage } from '../examples/sample.js';
import { command } from '../src/main.js';
import { confirmSource, inspectPackage, issue, parseReceipt } from '../src/release/receipt.js';
import { auditStore, readBounded, readPackage, retain } from '../src/release/store.js';
import { fromWave, toWave } from '../src/release/wave.js';
import { Desk } from '../src/stage/desk.js';
import { canonical, sha } from '../src/value.js';

function material() {
  const desk = new Desk(stage,rights(),[capture(),solo()]);
  const item = issue(desk,request());
  assert.ok('receipt' in item);
  return {desk,item,encoded:Buffer.from(canonical(item.receipt))};
}

async function scratch(t: {after(fn: () => Promise<void>): void}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(),'audio-evidence-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}

test('standard PCM wave preserves signed extrema and refuses malformed RIFF dimensions', () => {
  const source = Int16Array.of(-32768,1,32767,-12);
  const valid = toWave(source);
  assert.equal(valid.toString('ascii',0,4),'RIFF');
  assert.equal(valid.readUInt32LE(24),8000);
  assert.deepEqual(fromWave(valid),source);
  const stereo = Buffer.from(valid);
  stereo.writeUInt16LE(2,22);
  const odd = Buffer.concat([valid,Buffer.of(1)]);
  odd.writeUInt32LE(odd.length - 8,4);
  odd.writeUInt32LE(odd.length - 44,40);
  const omitted = valid.subarray(0,-2);
  assert.throws(() => fromWave(stereo), /mono PCM/);
  assert.throws(() => fromWave(odd), /byte count/);
  assert.throws(() => fromWave(omitted), /byte count/);
  assert.throws(() => toWave(new Int16Array(0)), /clip size/);
});

test('receipt binds interval, usage and source evidence to literal waveform', () => {
  const {desk,item,encoded} = material();
  const result = confirmSource(desk,encoded,item.wav);
  assert.equal(result.uid,item.receipt.uid);
  assert.equal(result.request.outlet,'radio');
  assert.equal(result.evidence.length,2);
  assert.equal(result.evidence[0]?.proofs[0]?.start,800);
  assert.equal(result.evidence[0]?.proofs.at(-1)?.end,1600);
  assert.deepEqual(result.permissions,['duet-radio']);
  assert.equal(result.waveform.hash,sha(item.wav));
  const tail = Buffer.from(item.wav);
  tail[tail.length-1] = tail[tail.length-1]! ^ 1;
  assert.throws(() => inspectPackage(encoded,tail), /waveform does not match/);
  const differentCue = Buffer.from(encoded.toString().replace('"cue":"duet"','"cue":"solo"'));
  assert.throws(() => parseReceipt(differentCue), /receipt digest/);
});

test('custody confirms only when the original program, grants and take can be replayed', () => {
  const {item,encoded} = material();
  const held = new Desk(stage,rights([
    ...rights().rulings,authority({id:'revoke-middle',ruling:'hold',start:1200,end:1300}),
  ]), [capture()]);
  const current = issue(held,request());
  assert.ok('denied' in current);
  assert.deepEqual(current.denied.reasons,['use-held']);
  assert.equal(inspectPackage(encoded,item.wav).uid,item.receipt.uid);
  assert.throws(() => confirmSource(held,encoded,item.wav),/source documents/);
  const missing = new Desk(stage,rights(),[solo()]);
  assert.throws(() => confirmSource(missing,encoded,item.wav),/cannot reproduce/);
  const alternate = new Desk(stage,rights(),[capture([block('mic',800,800,2400),block('bed',800,800,700)])]);
  assert.throws(() => confirmSource(alternate,encoded,item.wav),/cannot reproduce/);
});

test('internally consistent receipt hashes cannot excuse a broken time claim', () => {
  const {item} = material();
  const {uid:unused,...body} = structuredClone(item.receipt);
  body.evidence[0]!.proofs[0]!.start++;
  const encoded = Buffer.from(canonical({...body,uid:sha(canonical(body))}));
  assert.equal(parseReceipt(encoded).evidence[0]!.proofs[0]!.start,801);
  assert.throws(() => inspectPackage(encoded,item.wav), /consecutive samples/);
  body.evidence[0]!.proofs[0]!.start--;
  body.output.peakAt++;
  const changedMeter = Buffer.from(canonical({...body,uid:sha(canonical(body))}));
  assert.throws(() => inspectPackage(changedMeter,item.wav), /declared output/);
});

test('parallel delivery is idempotent and leaves only one signed-off folder', async t => {
  const root = await scratch(t);
  const {item,desk} = material();
  const results = await Promise.all([retain(root,item),retain(root,item),retain(root,item)]);
  assert.equal(results.filter(x=>x.status==='written').length,1);
  assert.equal(results.filter(x=>x.status==='retained').length,2);
  assert.deepEqual(await readdir(root),[item.receipt.uid]);
  const dir = results[0]!.directory;
  assert.deepEqual((await readdir(dir)).sort(),['excerpt.wav','receipt.json']);
  assert.deepEqual(await readPackage(dir,desk),item.receipt);
  assert.deepEqual(await auditStore(root),{verified:[item.receipt.uid],damaged:[],pending:0});
});

test('audit detects an interrupted inbox and a corrupted receipt independently', async t => {
  const root = await scratch(t);
  const {item,desk} = material();
  const other = issue(desk,soloRequest());
  assert.ok('receipt' in other);
  const a = await retain(root,item);
  const b = await retain(root,other);
  await mkdir(join(root,'.incoming-previous'));
  await writeFile(join(a.directory,'excerpt.wav'),item.wav.subarray(0,-2));
  const result = await auditStore(root);
  assert.deepEqual(result.verified,[b.receipt]);
  assert.equal(result.pending,1);
  assert.deepEqual(result.damaged,[{id:a.receipt,issue:'waveform does not match the receipt'}]);
  await assert.rejects(retain(root,item),/waveform does not match/);
  assert.equal((await readFile(join(a.directory,'excerpt.wav'))).length,item.wav.length-2);
  assert.equal((await readPackage(b.directory)).uid,b.receipt);
});

test('extra files, renamed evidence and symbolic links do not count as deliverables', async t => {
  const root = await scratch(t);
  const {item} = material();
  const entry = await retain(root,item);
  const report = join(entry.directory,'notes.txt');
  await writeFile(report,'stage note');
  await assert.rejects(readPackage(entry.directory),/exactly/);
  await rm(report);
  const alias = 'a'.repeat(64);
  await rename(entry.directory,join(root,alias));
  assert.equal((await auditStore(root)).damaged[0]?.issue,'directory name differs from receipt ID');
  await symlink(join(root,alias),entry.directory);
  await assert.rejects(readPackage(entry.directory),/real receipt directory/);
  assert.equal((await auditStore(root)).damaged.length,2);
});

test('bounded local file reads preserve empty documents and refuse unsafe paths', async t => {
  const root = await scratch(t);
  const flat = join(root,'buffer');
  await writeFile(flat,Buffer.of(1,2,3));
  assert.deepEqual(await readBounded(flat,3),Buffer.of(1,2,3));
  await assert.rejects(readBounded(flat,2),/exceeds 2 bytes/);
  await symlink(flat,join(root,'pointer'));
  await assert.rejects(readBounded(join(root,'pointer'),8),{code:'ELOOP'});
  await assert.rejects(readBounded(root,8),/regular file/);
  await writeFile(flat,Buffer.alloc(0));
  assert.deepEqual(await readBounded(flat,0),Buffer.alloc(0));
});

test('public commands can issue and then verify a release independent of other requests', async t => {
  const root = await scratch(t);
  const wire = join(root,'take.pul');
  const caseFile = join(root,'case.json');
  const requestFile = join(root,'request.json');
  await writeFile(wire,capture());
  await writeFile(caseFile,JSON.stringify({program:stage,rights:rights(),captures:['take.pul']}));
  await writeFile(requestFile,JSON.stringify(request()));
  const inventory = await command('inventory',[caseFile]);
  assert.deepEqual((inventory.data as {clips:{available:boolean}[]}).clips.map(q=>q.available),[true,false]);
  const result = await command('deliver',[caseFile,requestFile,join(root,'store')]);
  const directory = (result.data as {directory:string}).directory;
  const verified = await command('verify',[directory, caseFile]);
  assert.equal((verified.data as {sourceConfirmed:boolean}).sourceConfirmed,true);
  const ready = await command('review',[caseFile,requestFile]);
  assert.equal(ready.denied,false);
  await writeFile(requestFile,JSON.stringify(request({outlet:'stage'})));
  const denied = await command('deliver',[caseFile,requestFile,join(root,'store')]);
  assert.equal(denied.denied,true);
  assert.equal((await readdir(join(root,'store'))).length,1);
  await assert.rejects(command('verify',[]), /command arguments/);
});
