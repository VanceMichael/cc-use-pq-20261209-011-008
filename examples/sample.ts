import { encodeCapture, type BlockInput, type CaptureInput, type Track } from '../src/capture/pulse.js';
import type { ClipRequest, Program } from '../src/stage/program.js';
import type { Authority, Rights } from '../src/stage/rights.js';

export const anchor = 800;
export const v = {start: 800, end: 1600};
export const p = {start: 2400, end: 3200};
export const stage: Program = {
  id: 'night',
  edition: 'run-one',
  title: '合成舞台夜场',
  cues: [
    {id:'duet', title:'试演合唱', take:'duet-take', device:'desk-a', revision:1,
      ...v, bedRequired:true, limits:{minRms:200, maxPeak:24000, maxClipped:0}},
    {id:'solo', title:'独唱留档', take:'solo-take', device:'desk-a', revision:1,
      ...p, bedRequired:false, limits:{minRms:100,maxPeak:14000,maxClipped:0}},
  ],
};

export function authority(patch: Partial<Authority> = {}): Authority {
  return {id:'duet-radio',cue:'duet',revision:1,outlet:'radio',sound:'mix',ruling:'allow',...v,...patch};
}

export function rights(rulings = [
  authority(),
  authority({id:'duet-mic', sound:'mic'}),
  authority({id:'solo-archive', cue:'solo', outlet:'archive', sound:'mic', ...p}),
]): Rights {
  return {show:stage.id, edition:stage.edition, rulings};
}

export function request(patch: Partial<ClipRequest> = {}): ClipRequest {
  return {id:'radio-cut',cue:'duet',sound:'mix',outlet:'radio',...v,...patch};
}

export function block(track: Track, start: number, size: number, amplitude: number,
                      encoding: BlockInput['encoding'] = 'delta'): BlockInput {
  return {
    track,
    start,
    encoding,
    samples:Int16Array.from({length:size}, (_, i) => i % 30 < 15 ? amplitude : -amplitude),
  };
}

export function capture(blocks: readonly BlockInput[] = [
  block('bed', 1200, 400, 700, 'pcm'), block('mic', 800, 400, 2800),
  block('mic', 1200, 400, 3600), block('bed', 800, 400, 900),
], patch: Partial<CaptureInput> = {}): Buffer {
  return encodeCapture({show:'night',device:'desk-a',take:'duet-take',revision:1,blocks,...patch});
}

export function solo(): Buffer {
  return capture([block('mic', 2400, 800, 1300)], {take:'solo-take'});
}

export function soloRequest(): ClipRequest {
  return request({id:'solo-master',cue:'solo',sound:'mic',outlet:'archive',...p});
}
