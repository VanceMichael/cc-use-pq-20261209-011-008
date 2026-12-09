import { DeskError, MAX_CLIP, contains, gaps, order, overlap, type Span } from '../value.js';
import { decodeCapture, type Block, type Capture, type Track } from './pulse.js';

export interface BlockProof extends Span {
  capture: string;
  block: string;
  ordinal: number;
}

export interface TrackSlice extends Span {
  track: Track;
  samples: Int16Array;
  proofs: BlockProof[];
}

export type SliceResult =
  | {ok: true; slice: TrackSlice}
  | {ok: false; gaps: Span[]; conflicts: Span[]};

type IndexedBlock = Block & {capture: string};

export interface TakeInventory {
  show: string;
  take: string;
  device: string;
  revision: number;
  capture: string;
  mic: readonly IndexedBlock[];
  bed: readonly IndexedBlock[];
}

const MAX_INPUTS = 24;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;

function ambiguous(window: Span, blocks: readonly IndexedBlock[]): Span[] {
  const result: Span[] = [];
  let right = window.start;
  for (const item of blocks) {
    const inside = overlap(window, item);
    if (!inside) continue;
    if (right > inside.start) result.push({start: inside.start, end: Math.min(right, inside.end)});
    right = Math.max(right, inside.end);
  }
  return result;
}

function index(capture: Capture): TakeInventory {
  const mic: IndexedBlock[] = [];
  const bed: IndexedBlock[] = [];
  const seen = new Set<string>();
  for (const block of capture.blocks) {
    if (seen.has(block.digest)) continue;
    seen.add(block.digest);
    const track = block.track === 'mic' ? mic : bed;
    track.push({...block, capture: capture.fingerprint});
  }
  return {
    show: capture.show,
    take: capture.take,
    device: capture.device,
    revision: capture.revision,
    capture: capture.fingerprint,
    mic: mic.sort(order),
    bed: bed.sort(order),
  };
}

export class Inventory {
  private readonly revisions = new Map<string, TakeInventory>();

  constructor(readonly show: string, inputs: readonly Buffer[]) {
    if (inputs.length > MAX_INPUTS) throw new DeskError('budget', 'too many capture files');
    let bytes = 0;
    for (const wire of inputs) {
      bytes += wire.length;
      if (bytes > MAX_INPUT_BYTES) throw new DeskError('budget', 'combined capture size exceeds limit');
      const capture = decodeCapture(wire);
      if (capture.show !== show) throw new DeskError('conflict', 'capture belongs to another show');
      const id = Inventory.id(capture.take, capture.device, capture.revision);
      const previous = this.revisions.get(id);
      if (previous && previous.capture !== capture.fingerprint) {
        throw new DeskError('conflict', `two capture files claim ${id}`);
      }
      if (!previous) this.revisions.set(id, index(capture));
    }
  }

  private static id(take: string, device: string, revision: number): string {
    return [take, device, revision].join('/');
  }

  get(take: string, device: string, revision: number): TakeInventory | undefined {
    return this.revisions.get(Inventory.id(take, device, revision));
  }

  summary(): {take: string; device: string; revision: number; capture: string}[] {
    return [...this.revisions.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, file]) => ({
      take: file.take,
      device: file.device,
      revision: file.revision,
      capture: file.capture,
    }));
  }
}

export function takeSlice(take: TakeInventory, kind: Track, window: Span): SliceResult {
  const size = window.end - window.start;
  if (size < 1 || size > MAX_CLIP) throw new DeskError('budget', 'preview is outside the clip size limit');
  const blocks = take[kind].filter(item => overlap(item, window));
  const missing = gaps(window, blocks);
  const conflicts = ambiguous(window, blocks);
  if (missing.length || conflicts.length) return {ok: false, gaps: missing, conflicts};
  const samples = new Int16Array(size);
  const proofs: BlockProof[] = [];
  for (const block of blocks) {
    const portion = overlap(block, window)!;
    const start = portion.start - block.start;
    const end = portion.end - block.start;
    samples.set(block.samples.subarray(start, end), portion.start - window.start);
    proofs.push({
      ...portion,
      block: block.digest,
      capture: block.capture,
      ordinal: block.ordinal,
    });
  }
  return {ok: true, slice: {...window, track: kind, samples, proofs}};
}

export function covered(take: TakeInventory, kind: Track, window: Span): Span[] {
  return take[kind].map(item => contains(window, item) ? {start: item.start, end: item.end} : overlap(item, window))
    .filter((item): item is Span => item !== undefined);
}
