import assert from 'node:assert/strict';
import test from 'node:test';
import { authority, block, capture, request, rights, solo, soloRequest, stage } from '../examples/sample.js';
import { compareDecisions, Desk } from '../src/stage/desk.js';
import { measure, segmentSignals } from '../src/stage/meter.js';
import { readProgram, readRequest } from '../src/stage/program.js';
import { readRights } from '../src/stage/rights.js';
import { reviewSlate } from '../src/stage/slate.js';

test('stage windows can meet at the same frame and remain independently queryable', () => {
  const data = structuredClone(stage);
  data.cues[1]!.start = data.cues[0]!.end;
  data.cues.reverse();
  const program = readProgram(data);
  assert.deepEqual(program.cues.map(cue=>cue.id), ['duet', 'solo']);
  assert.equal(program.cues[1]?.start, program.cues[0]?.end);
  data.cues[0]!.start--;
  assert.throws(() => readProgram(data), /overlap/);
  assert.equal(stage.cues[1]?.start, 2400);
});

test('program and request refuse broader scopes and invalid values', () => {
  assert.throws(() => readProgram({...stage, unknown:0}), /unknown program field/);
  assert.throws(() => readProgram({...stage, cues:[stage.cues[0],stage.cues[0]]}), /duplicate cue/);
  const corrected = structuredClone(stage);
  corrected.cues[0]!.limits.minRms = 24001;
  assert.throws(() => readProgram(corrected), /minimum RMS/);
  assert.throws(() => readRequest(request({start:600000,end:600000})), /clip request end/);
  assert.throws(() => readRequest(request({start:0,end:360001})), /45 seconds/);
  const desk = new Desk(stage, rights(), [capture()]);
  assert.throws(() => desk.assess(request({start:799})), /outside the cue/);
  assert.throws(() => desk.assess(request({cue:'missing'})), /not in this program/);
  assert.throws(() => desk.assess({...request(),outlet:'any'}), /outlet must be/);
});

test('approval covers the exact edition, sound, revision and outlet', () => {
  const wrongSound = authority({id:'mic-right',sound:'mic'});
  const rightOutlet = authority({id:'archive-right',outlet:'archive'});
  const nextEdit = authority({id:'new-edit',revision:2});
  const desk = new Desk(stage, rights([wrongSound,rightOutlet,nextEdit]), [capture()]);
  const result = desk.assess(request());
  assert.deepEqual(result.decision.use.allowances, []);
  assert.deepEqual(result.decision.use.missing, [{start:800,end:1600}]);
  assert.deepEqual(result.decision.reasons, ['use-uncovered']);
  assert.equal(result.samples, undefined);
  assert.equal(desk.assess(request({sound:'mic'})).decision.accepted, true);
  assert.equal(desk.assess(request({outlet:'archive'})).decision.accepted, true);
  assert.throws(() => new Desk(stage, {...rights(),edition:'run-two'}, []), /different program edition/);
  assert.throws(() => readRights(rights([authority(), authority()])), /duplicate authority/);
});

test('adjacent approvals add coverage but a narrow hold still intercepts the handoff', () => {
  const rules = rights([
    authority({start:800,end:1210}),
    authority({id:'second-cut',start:1210,end:1600}),
    authority({id:'hold-bridge',ruling:'hold',start:1190,end:1220}),
  ]);
  const desk = new Desk(stage, rules, [capture()]);
  const blocked = desk.assess(request()).decision;
  assert.deepEqual(blocked.use.allowances, ['duet-radio','second-cut']);
  assert.deepEqual(blocked.use.missing, []);
  assert.deepEqual(blocked.use.holds, ['hold-bridge']);
  assert.deepEqual(blocked.use.held, [{start:1190,end:1220}]);
  assert.equal(desk.assess(request({end:1190})).decision.accepted, true);
  assert.equal(desk.assess(request({start:1220})).decision.accepted, true);
  const hole = new Desk(stage, rights([
    authority({end:1200}),authority({id:'late',start:1201}),
  ]), [capture()]).assess(request()).decision;
  assert.deepEqual(hole.use.missing,[{start:1200,end:1201}]);
});

test('measurement conserves segment positions and handles both signed PCM endpoints', () => {
  const samples = Int16Array.of(3, 60, 65, -32768, 32767, -32760, 60, 2);
  const inspected = measure(samples,30);
  assert.equal(inspected.peak,32768);
  assert.equal(inspected.peakAt,33);
  assert.equal(inspected.clipped,3);
  assert.equal(inspected.lastClipped,35);
  assert.equal(inspected.leadingQuiet,2);
  assert.equal(inspected.trailingQuiet,2);
  const quiet = measure(Int16Array.of(0,0,0),42);
  assert.equal(quiet.peakAt,42);
  assert.equal(quiet.leadingQuiet,3);
  assert.equal(quiet.trailingQuiet,3);
  assert.equal(quiet.lastClipped,null);
  assert.throws(() => measure(new Int16Array(0),42), /empty/);
});

test('last partial meter window is included with an absolute frame offset', () => {
  const samples = new Int16Array(161);
  samples[80] = 520;
  samples[160] = -400;
  const output = segmentSignals(samples,500,80);
  assert.deepEqual(output.map(item=>[item.start,item.end,item.signal.frames]), [[500,580,80],[580,660,80],[660,661,1]]);
  assert.equal(output[1]?.signal.peakAt,580);
  assert.equal(output[2]?.signal.rms,400);
  assert.equal(output[0]?.signal.rms,0);
  assert.throws(() => segmentSignals(samples,500,79), /meter window/);
});

test('possibly coherent individual tracks can saturate a mix or cancel it', () => {
  const mic = block('mic',800,800,22000);
  const bed = block('bed',800,800,12000);
  const saturated = new Desk(stage,rights(),[capture([mic,bed])]).assess(request());
  assert.equal(saturated.decision.evidence[0]?.signal.clipped,0);
  assert.equal(saturated.decision.evidence[1]?.signal.clipped,0);
  assert.equal(saturated.decision.mixSaturations,800);
  assert.equal(saturated.decision.output?.peak,32768);
  assert.deepEqual(saturated.decision.reasons,['output-peak','output-clipped']);
  const opposite = {...bed,samples:Int16Array.from(mic.samples, sample => -sample)};
  const cancelled = new Desk(stage,rights(),[capture([mic,opposite])]).assess(request());
  assert.equal(cancelled.decision.mixSaturations,0);
  assert.equal(cancelled.decision.output?.peak,0);
  assert.ok(cancelled.samples?.every(sample => sample === 0));
});

test('a missing or ambiguous accompaniment prevents release according to the cue', () => {
  const mic = block('mic',800,800,2000);
  const gap = block('bed',802,798,200);
  const isolated = new Desk(stage,rights(),[capture([mic,gap]),solo()]);
  const held = isolated.assess(request({sound:'mic'})).decision;
  assert.equal(held.accepted,false);
  assert.equal(held.output,null);
  assert.deepEqual(held.coverage,[{track:'bed',gaps:[{start:800,end:802}],conflicts:[]}]);
  assert.equal(held.evidence[0]?.track,'mic');
  assert.equal(isolated.assess(request({sound:'mic',start:802})).decision.accepted,true);
  assert.equal(isolated.assess(soloRequest()).decision.accepted,true);
  const overlap = new Desk(stage,rights(),[
    capture([mic,block('bed',800,800,400),block('bed',900,120,400)]),
  ]).assess(request()).decision;
  assert.deepEqual(overlap.coverage[0]?.conflicts,[{start:900,end:1020}]);
  assert.deepEqual(overlap.reasons,['bed-overlap']);
});

test('a newer exact capture does not implicitly replace the scheduled take', () => {
  const open = stage.cues[0]!;
  const old = capture();
  const newFile = capture([block('mic',800,800,120),block('bed',800,800,700)],{revision:2});
  const before = new Desk(stage,rights(),[newFile,old]);
  assert.equal(before.assess(request()).decision.revision,1);
  assert.equal(before.assess(request()).decision.accepted,true);
  const newStage = {...stage,cues:[{...open,revision:2},stage.cues[1]]};
  const after = new Desk(newStage,rights(),[newFile,old]).assess(request()).decision;
  const delta = compareDecisions(before.assess(request()).decision, after);
  assert.equal(delta.releaseChanged,true);
  assert.equal(delta.captureChanged,true);
  assert.deepEqual(delta.introduced,['use-uncovered','microphone-too-quiet']);
  assert.ok(delta.outputDelta!.rms < 0);
  assert.throws(() => compareDecisions(after,{...after,capture:null,request:soloRequest()}), /same request/);
});

test('slate separates cumulative accepted regions from blocked reasons and outlets', () => {
  const desk = new Desk(stage, rights(), [capture(),solo()]);
  const missing = request({id:'stage-cut',outlet:'stage'});
  const a = request({id:'early',end:1250});
  const b = request({id:'late',start:1200});
  const c = soloRequest();
  const report = reviewSlate(desk,{id:'slate',requests:[a,missing,b,c]});
  assert.equal(report.accepted,3);
  assert.equal(report.blocked,1);
  assert.deepEqual(report.byProblem,[{reason:'use-uncovered',requests:['stage-cut']}]);
  assert.deepEqual(report.byOutlet.find(x=>x.outlet==='radio')?.durations, [{start:800,end:1600}]);
  assert.deepEqual(report.byOutlet.find(x=>x.outlet==='stage')?.durations, []);
  assert.equal(new Set(report.items.map(entry=>entry.decision)).size,4);
  assert.throws(() => reviewSlate(desk,{id:'slate',requests:[a,a]}), /duplicate request/);
});
