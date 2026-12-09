import {
  canonical, contains, DeskError, fields, flag, integer, key, list, MAX_CLIP, order, overlap,
  record, sha, span, text, unique, type Span,
} from '../value.js';
import type { Track } from '../capture/pulse.js';

export type Outlet = 'stage' | 'radio' | 'archive';
export type Sound = Track | 'mix';

export interface SignalLimits {
  minRms: number;
  maxPeak: number;
  maxClipped: number;
}

export interface Cue extends Span {
  id: string;
  title: string;
  take: string;
  device: string;
  revision: number;
  bedRequired: boolean;
  limits: SignalLimits;
}

export interface Program {
  id: string;
  edition: string;
  title: string;
  cues: Cue[];
}

export interface ClipRequest extends Span {
  id: string;
  cue: string;
  sound: Sound;
  outlet: Outlet;
}

export function sound(value: unknown): Sound {
  if (value !== 'mic' && value !== 'bed' && value !== 'mix') {
    throw new DeskError('input', 'sound must be mic, bed or mix');
  }
  return value;
}

export function outlet(value: unknown): Outlet {
  if (value !== 'stage' && value !== 'radio' && value !== 'archive') {
    throw new DeskError('input', 'outlet must be stage, radio or archive');
  }
  return value;
}

function signalLimits(value: unknown): SignalLimits {
  const source = record(value, 'signal limits');
  fields(source, ['minRms', 'maxPeak', 'maxClipped'], 'signal limits');
  const maxPeak = integer(source.maxPeak, 'maximum peak', 1, 32768);
  return {
    minRms: integer(source.minRms, 'minimum RMS', 0, maxPeak),
    maxPeak,
    maxClipped: integer(source.maxClipped, 'maximum clipped frames', 0, MAX_CLIP),
  };
}

function cue(value: unknown): Cue {
  const source = record(value, 'cue');
  fields(source, ['id', 'title', 'take', 'device', 'revision', 'start', 'end', 'bedRequired', 'limits'], 'cue');
  const window = span({start: source.start, end: source.end}, 'cue');
  return {
    ...window,
    id: key(source.id, 'cue id'),
    title: text(source.title, 'cue title', 120),
    take: key(source.take, 'cue take'),
    device: key(source.device, 'cue device'),
    revision: integer(source.revision, 'capture revision', 1, 65535),
    bedRequired: flag(source.bedRequired, 'bed required'),
    limits: signalLimits(source.limits),
  };
}

export function readProgram(value: unknown): Program {
  const source = record(value, 'program');
  fields(source, ['id', 'edition', 'title', 'cues'], 'program');
  const cues = list(source.cues, 'cues', 1, 96).map(cue);
  unique(cues.map(item => item.id), 'cue identifier');
  cues.sort(order);
  for (let i = 1; i < cues.length; i++) {
    if (overlap(cues[i - 1]!, cues[i]!)) {
      throw new DeskError('conflict', `schedule cues ${cues[i - 1]!.id} and ${cues[i]!.id} overlap`);
    }
  }
  return {
    id: key(source.id, 'program identifier'),
    edition: key(source.edition, 'program edition'),
    title: text(source.title, 'program title', 120),
    cues,
  };
}

export function programId(program: Program): string {
  return sha(canonical(program));
}

export function readRequest(value: unknown): ClipRequest {
  const source = record(value, 'clip request');
  fields(source, ['id', 'cue', 'sound', 'outlet', 'start', 'end'], 'clip request');
  const window = span({start: source.start, end: source.end}, 'clip request');
  if (window.end - window.start > MAX_CLIP) {
    throw new DeskError('budget', 'clip request exceeds 45 seconds');
  }
  return {
    ...window,
    id: key(source.id, 'request id'),
    cue: key(source.cue, 'request cue'),
    sound: sound(source.sound),
    outlet: outlet(source.outlet),
  };
}

export function locate(program: Program, request: ClipRequest): Cue {
  const entry = program.cues.find(item => item.id === request.cue);
  if (!entry) throw new DeskError('input', 'requested cue is not in this program');
  if (!contains(entry, request)) throw new DeskError('input', 'requested frames extend outside the cue');
  return entry;
}

export function tracksFor(entry: Cue, part: Sound): Track[] {
  if (part === 'mix' || entry.bedRequired) return ['mic', 'bed'];
  return part === 'bed' ? ['mic', 'bed'] : ['mic'];
}
