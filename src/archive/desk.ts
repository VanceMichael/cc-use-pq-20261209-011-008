import { decodeBlockRecord, type Block, type Track } from '../capture/pulse.js';
import type { TakeInventory } from '../capture/inventory.js';
import {
  buildCatalog, type Catalog, type CatalogBlock, type CatalogEntry,
  GUARANTEED_BLOCK_BUDGET, GUARANTEED_FRAMES, logicalId, MEDIUM_READ_BUDGET,
} from './catalog.js';
import { Medium } from './medium.js';
import { DeskError, overlap, order, sha, type Span } from '../value.js';
import {
  assembleDecision, type Assessment, type Decision,
} from '../stage/desk.js';
import {
  locate, programId, readRequest, tracksFor, type ClipRequest, type Cue,
} from '../stage/program.js';
import { rightsId } from '../stage/rights.js';

export interface DamagedBlock {
  ordinal: number;
  track: Track;
  start: number;
  end: number;
  issue: string;
}

export interface ArchiveAssessment {
  assessment: Assessment;
  mediumReads: number;
  damaged: DamagedBlock[];
  selectedCapture: string | null;
}

interface IndexedBlock extends Block {
  capture: string;
}

function windowSignature(entry: CatalogEntry, track: Track, window: Span): string {
  const overlapping = entry.blocks
    .filter(block => block.track === track && overlap(block, window))
    .sort(order);
  const pieces = overlapping.map(block => {
    const piece = overlap(block, window)!;
    return `${piece.start}:${piece.end}@${block.digest}`;
  });
  return sha(JSON.stringify({track, start: window.start, end: window.end, pieces}));
}

function neededBlocks(
  entries: readonly CatalogEntry[],
  cue: Cue,
  request: ClipRequest,
): {entry: CatalogEntry; blocks: CatalogBlock[]}[] {
  const tracks = new Set(tracksFor(cue, request.sound));
  return entries.map(entry => ({
    entry,
    blocks: entry.blocks.filter(block =>
      tracks.has(block.track) && overlap(block, request) !== undefined),
  }));
}

/**
 * Sparse archive counterpart of Desk. The catalog (already confirmed during
 * intake) supplies framing and digests; only the blocks actually covering a
 * request are fetched from the original medium, inside a byte budget.
 */
export class ArchiveDesk {
  readonly programFingerprint: string;
  readonly rightsFingerprint: string;

  constructor(readonly catalog: Catalog) {
    this.programFingerprint = programId(catalog.program);
    this.rightsFingerprint = rightsId(catalog.rights);
  }

  private entriesFor(cue: Cue): CatalogEntry[] {
    const wanted = logicalId(cue);
    return this.catalog.entries
      .filter(entry => logicalId(entry) === wanted && entry.show === this.catalog.program.id)
      .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  }

  private chooseEntries(
    entries: readonly CatalogEntry[],
    cue: Cue,
    request: ClipRequest,
    pinned: string | null,
  ): {selected: CatalogEntry[]; conflict: boolean} {
    if (pinned) {
      const match = entries.find(entry => entry.fingerprint === pinned);
      if (!match) throw new DeskError('receipt', 'the capture named by the receipt is not in this archive');
      return {selected: [match], conflict: false};
    }
    if (entries.length <= 1) return {selected: [...entries], conflict: false};
    for (const track of tracksFor(cue, request.sound)) {
      const signature = windowSignature(entries[0]!, track, request);
      if (entries.some(entry => windowSignature(entry, track, request) !== signature)) {
        return {selected: [], conflict: true};
      }
    }
    const located = entries.filter(entry => entry.location !== null);
    return {selected: located.length ? [located[0]!] : [entries[0]!], conflict: false};
  }

  private async materialize(
    entry: CatalogEntry,
    blocks: readonly CatalogBlock[],
  ): Promise<{take: TakeInventory; damaged: DamagedBlock[]; read: number}> {
    if (entry.location === null) {
      throw new DeskError('io', `archived capture ${entry.fingerprint} has no current location`);
    }
    const medium = new Medium(entry.location, entry.byteCount);
    const decoded: IndexedBlock[] = [];
    const damaged: DamagedBlock[] = [];
    let read = 0;
    try {
      for (const block of blocks) {
        let record: Buffer;
        try {
          record = await medium.readRecord({offset: block.offset, recordBytes: block.recordBytes});
        } catch (error) {
          damaged.push({
            ordinal: block.ordinal, track: block.track, start: block.start, end: block.end,
            issue: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        read += block.recordBytes;
        try {
          const found = decodeBlockRecord(record, block.ordinal, 0).block;
          if (found.start !== block.start || found.end !== block.end ||
              found.track !== block.track || found.digest !== block.digest ||
              found.offset !== 0 || found.recordBytes !== block.recordBytes) {
            throw new DeskError('conflict', 'block framing differs from the archived catalog');
          }
          decoded.push({...found, offset: block.offset, capture: entry.fingerprint});
        } catch (error) {
          damaged.push({
            ordinal: block.ordinal, track: block.track, start: block.start, end: block.end,
            issue: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      await medium.close();
    }
    const take: TakeInventory = {
      show: entry.show,
      take: entry.take,
      device: entry.device,
      revision: entry.revision,
      capture: entry.fingerprint,
      mic: decoded.filter(block => block.track === 'mic').sort(order),
      bed: decoded.filter(block => block.track === 'bed').sort(order),
    };
    return {take, damaged, read};
  }

  /**
   * Charges every distinct block record the request needs before any medium
   * access. The 512 KiB cap is a hard ceiling for every session; the smaller
   * 256 KiB block budget is the guaranteed tier for requests within 8000 frames.
   */
  private preflightBudget(
    entries: readonly {entry: CatalogEntry; blocks: CatalogBlock[]}[],
    request: ClipRequest,
  ): number {
    const unique = new Set<string>();
    let total = 0;
    for (const group of entries) {
      for (const block of group.blocks) {
        const key = `${group.entry.fingerprint}:${block.ordinal}`;
        if (unique.has(key)) continue;
        unique.add(key);
        total += block.recordBytes;
      }
    }
    const frames = request.end - request.start;
    if (frames <= GUARANTEED_FRAMES && total > GUARANTEED_BLOCK_BUDGET) {
      throw new DeskError('budget',
        `request touches ${total} block bytes, above the ${GUARANTEED_BLOCK_BUDGET} guaranteed budget`);
    }
    if (total > MEDIUM_READ_BUDGET) {
      throw new DeskError('budget', 'request needs more capture bytes than one session may read');
    }
    return total;
  }

  async assess(raw: unknown, pinnedCapture: string | null = null): Promise<ArchiveAssessment> {
    const request = readRequest(raw);
    const cue = locate(this.catalog.program, request);
    const matches = this.entriesFor(cue);
    if (!matches.length) {
      const assessment = this.assembleMissing(request, cue);
      return {assessment, mediumReads: 0, damaged: [], selectedCapture: null};
    }
    const {selected, conflict} = this.chooseEntries(matches, cue, request, pinnedCapture);
    if (conflict) {
      const assessment = this.assembleConflict(request, cue);
      return {assessment, mediumReads: 0, damaged: [], selectedCapture: null};
    }
    const plan = neededBlocks(selected, cue, request);
    this.preflightBudget(plan, request);

    const takes: TakeInventory[] = [];
    const damaged: DamagedBlock[] = [];
    let read = 0;
    let selectedCapture: string | null = null;
    for (const group of plan) {
      const result = await this.materialize(group.entry, group.blocks);
      read += result.read;
      damaged.push(...result.damaged);
      takes.push(result.take);
      selectedCapture = group.entry.fingerprint;
    }

    const damageReasons = [...new Set(damaged.map(block => block.track + '-block-damaged'))];
    const combined = takes.length === 1 ? takes[0]! : mergeTakes(takes);
    const assessment = assembleDecision(
      this.catalog.program, this.catalog.rights, this.programFingerprint,
      this.rightsFingerprint, request, cue, combined, damageReasons);
    return {assessment, mediumReads: read, damaged, selectedCapture};
  }

  private assembleMissing(request: ClipRequest, cue: Cue): Assessment {
    return assembleDecision(this.catalog.program, this.catalog.rights, this.programFingerprint,
      this.rightsFingerprint, request, cue, undefined);
  }

  private assembleConflict(request: ClipRequest, cue: Cue): Assessment {
    const defects = tracksFor(cue, request.sound).map(track => ({
      track, gaps: [] as Span[], conflicts: [{start: request.start, end: request.end}],
    }));
    const base = assembleDecision(this.catalog.program, this.catalog.rights, this.programFingerprint,
      this.rightsFingerprint, request, cue, undefined);
    const decision: Decision = {
      ...base.decision,
      coverage: defects,
      reasons: ['capture-conflict'],
      accepted: false,
      capture: null,
    };
    return {decision};
  }
}

function mergeTakes(takes: readonly TakeInventory[]): TakeInventory {
  const first = takes[0]!;
  return {
    ...first,
    mic: takes.flatMap(take => take.mic).sort(order),
    bed: takes.flatMap(take => take.bed).sort(order),
  };
}

export function catalogFromDecoded(
  program: Catalog['program'],
  rights: Catalog['rights'],
  decoded: {
    fingerprint: string; byteCount: number; location: string | null;
    show: string; take: string; device: string; revision: number; blocks: Block[];
  }[],
): Catalog {
  const entries: CatalogEntry[] = decoded.map(item => ({
    fingerprint: item.fingerprint,
    show: item.show,
    take: item.take,
    device: item.device,
    revision: item.revision,
    byteCount: item.byteCount,
    location: item.location,
    blocks: item.blocks.map(block => ({
      ordinal: block.ordinal,
      track: block.track,
      start: block.start,
      end: block.end,
      digest: block.digest,
      offset: block.offset,
      recordBytes: block.recordBytes,
    })),
  }));
  return buildCatalog(program, rights, entries);
}
