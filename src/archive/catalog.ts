import {
  canonical, DeskError, fields, hex, integer, json, key, list, record, sha, text,
} from '../value.js';
import type { Program } from '../stage/program.js';
import type { Rights } from '../stage/rights.js';
import type { Track } from '../capture/pulse.js';

export const GUARANTEED_FRAMES = 8000;
export const GUARANTEED_BLOCK_BUDGET = 256 * 1024;
export const MEDIUM_READ_BUDGET = 512 * 1024;
export const CATALOG_NAME = 'catalog.json';
const MAX_BLOCK_RECORD = 4096 * 3 + 42;

export interface CatalogBlock {
  ordinal: number;
  track: Track;
  start: number;
  end: number;
  digest: string;
  offset: number;
  recordBytes: number;
}

export interface CatalogEntry {
  fingerprint: string;
  show: string;
  take: string;
  device: string;
  revision: number;
  byteCount: number;
  location: string | null;
  blocks: CatalogBlock[];
}

export interface CatalogBody {
  version: 1;
  program: Program;
  rights: Rights;
  entries: CatalogEntry[];
}

export interface Catalog extends CatalogBody {
  uid: string;
}

export function logicalId(entry: { take: string; device: string; revision: number }): string {
  return [entry.take, entry.device, entry.revision].join('/');
}

function parseBlock(raw: unknown): CatalogBlock {
  const value = record(raw, 'catalog block');
  fields(value, ['ordinal', 'track', 'start', 'end', 'digest', 'offset', 'recordBytes'], 'catalog block');
  if (value.track !== 'mic' && value.track !== 'bed') throw new DeskError('receipt', 'catalog track code is invalid');
  const start = integer(value.start, 'block start', 0, 959999);
  const end = integer(value.end, 'block end', start + 1, 960000);
  const offset = integer(value.offset, 'block offset', 0, 4 * 1024 * 1024);
  return {
    ordinal: integer(value.ordinal, 'block ordinal', 0, 4095),
    track: value.track,
    start,
    end,
    digest: hex(value.digest, 'block digest'),
    offset,
    recordBytes: integer(value.recordBytes, 'block record size', 42, MAX_BLOCK_RECORD),
  };
}

function parseEntry(raw: unknown): CatalogEntry {
  const value = record(raw, 'catalog entry');
  fields(value, ['fingerprint', 'show', 'take', 'device', 'revision', 'byteCount', 'location', 'blocks'], 'catalog entry');
  const blocks = list(value.blocks, 'catalog blocks', 1, 4096).map(parseBlock);
  const ordinals = new Set(blocks.map(block => block.ordinal));
  if (ordinals.size !== blocks.length) throw new DeskError('receipt', 'catalog block ordinals repeat');
  return {
    fingerprint: hex(value.fingerprint, 'capture fingerprint'),
    show: key(value.show, 'capture show'),
    take: key(value.take, 'capture take'),
    device: key(value.device, 'capture device'),
    revision: integer(value.revision, 'capture revision', 1, 65535),
    byteCount: integer(value.byteCount, 'capture byte count', 33, 4 * 1024 * 1024),
    location: value.location === null ? null : text(value.location, 'capture location', 4096),
    blocks,
  };
}

export function buildCatalog(program: Program, rights: Rights, entries: CatalogEntry[]): Catalog {
  const body: CatalogBody = {version: 1, program, rights, entries: [...entries].sort(compareEntries)};
  return {...body, uid: sha(canonical(body))};
}

function compareEntries(a: CatalogEntry, b: CatalogEntry): number {
  const left = logicalId(a);
  const right = logicalId(b);
  return left.localeCompare(right) || a.fingerprint.localeCompare(b.fingerprint);
}

export function encodeCatalog(catalog: CatalogBody): Buffer {
  const body: CatalogBody = {version: 1, program: catalog.program, rights: catalog.rights, entries: catalog.entries};
  const sealed = {...body, uid: sha(canonical(body))};
  return Buffer.from(canonical(sealed));
}

export function parseCatalog(bytes: Uint8Array): Catalog {
  const raw = record(json(bytes, 16 * 1024 * 1024, 'archive catalog'), 'archive catalog');
  fields(raw, ['version', 'uid', 'program', 'rights', 'entries'], 'archive catalog');
  if (raw.version !== 1) throw new DeskError('receipt', 'unsupported archive catalog version');
  const uid = hex(raw.uid, 'catalog uid');
  const program = raw.program;
  const rights = raw.rights;
  const entries = list(raw.entries, 'catalog entries', 1, 24).map(parseEntry);
  const body: CatalogBody = {
    version: 1,
    program: program as Program,
    rights: rights as Rights,
    entries,
  };
  const computed = sha(canonical(body));
  if (uid !== computed) throw new DeskError('receipt', 'archive catalog digest mismatch');
  const fingerprints = new Set(entries.map(entry => entry.fingerprint));
  if (fingerprints.size !== entries.length) throw new DeskError('receipt', 'catalog lists a capture twice');
  return {...body, uid};
}
