import {
  canonical, DeskError, fields, gaps, integer, key, list, order, overlap, record, sha,
  span, unique, type Span,
} from '../value.js';
import { outlet, sound, type ClipRequest, type Cue, type Outlet, type Sound } from './program.js';

export interface Authority extends Span {
  id: string;
  cue: string;
  revision: number;
  outlet: Outlet;
  sound: Sound;
  ruling: 'allow' | 'hold';
}

export interface Rights {
  show: string;
  edition: string;
  rulings: Authority[];
}

export interface RightResult {
  missing: Span[];
  held: Span[];
  allowances: string[];
  holds: string[];
}

function authority(value: unknown): Authority {
  const source = record(value, 'authority');
  fields(source, ['id', 'cue', 'revision', 'outlet', 'sound', 'ruling', 'start', 'end'], 'authority');
  if (source.ruling !== 'allow' && source.ruling !== 'hold') {
    throw new DeskError('input', 'authority ruling must be allow or hold');
  }
  return {
    ...span({start: source.start, end: source.end}, 'authority'),
    id: key(source.id, 'authority id'),
    cue: key(source.cue, 'authority cue'),
    revision: integer(source.revision, 'authority capture revision', 1, 65535),
    outlet: outlet(source.outlet),
    sound: sound(source.sound),
    ruling: source.ruling,
  };
}

export function readRights(value: unknown): Rights {
  const source = record(value, 'rights');
  fields(source, ['show', 'edition', 'rulings'], 'rights');
  const rulings = list(source.rulings, 'rulings', 0, 512).map(authority);
  unique(rulings.map(item => item.id), 'authority id');
  rulings.sort((a, b) => order(a, b) || a.id.localeCompare(b.id));
  return {show: key(source.show, 'rights show'), edition: key(source.edition, 'rights edition'), rulings};
}

export function rightsId(rights: Rights): string {
  return sha(canonical(rights));
}

export function ruleOn(rights: Rights, cue: Cue, request: ClipRequest): RightResult {
  const allows: Span[] = [];
  const held: Span[] = [];
  const allowances: string[] = [];
  const holds: string[] = [];
  for (const ruling of rights.rulings) {
    if (ruling.cue !== cue.id || ruling.revision !== cue.revision ||
        ruling.outlet !== request.outlet || ruling.sound !== request.sound) continue;
    const window = overlap(request, ruling);
    if (!window) continue;
    if (ruling.ruling === 'allow') {
      allowances.push(ruling.id);
      allows.push(window);
    } else {
      holds.push(ruling.id);
      held.push(window);
    }
  }
  return {missing: gaps(request, allows), held, allowances, holds};
}
