import {
  mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { decodeCapture, type Capture } from '../capture/pulse.js';
import { DeskError, sha } from '../value.js';
import { readProgram, type Program } from '../stage/program.js';
import { readRights, type Rights } from '../stage/rights.js';
import {
  buildCatalog, Catalog, CATALOG_NAME, encodeCatalog, logicalId, parseCatalog, type CatalogEntry,
} from './catalog.js';

export const MAX_INTAKE_BYTES = 48 * 1024 * 1024;
const MAX_CAPTURES = 24;

export interface IntakeResult {
  catalog: string;
  uid: string;
  verified: {fingerprint: string; logical: string; location: string}[];
  merged: number;
}

/**
 * Initial acceptance: every incoming capture is read and verified in full
 * (outer package digest plus every block digest and payload arithmetic),
 * then sealed into a self-checking catalog that needs no re-reading later.
 */
export async function intake(
  archiveDir: string,
  programData: unknown,
  rightsData: unknown,
  files: readonly string[],
): Promise<IntakeResult> {
  const program = readProgram(programData);
  const rights = readRights(rightsData);
  if (program.id !== rights.show || program.edition !== rights.edition) {
    throw new DeskError('conflict', 'rights refer to a different program edition');
  }
  if (files.length < 1 || files.length > MAX_CAPTURES) {
    throw new DeskError('input', 'intake requires 1 to 24 capture files');
  }
  const uniquePaths = new Set(finesse(files));
  const previous = await tryLoadCatalog(archiveDir);
  const byFingerprint = new Map<string, CatalogEntry>();
  if (previous) {
    for (const entry of previous.entries) byFingerprint.set(entry.fingerprint, entry);
  }

  let combined = 0;
  const verified: IntakeResult['verified'] = [];
  for (const file of uniquePaths) {
    const wire = await readFile(file);
    combined += wire.length;
    if (combined > MAX_INTAKE_BYTES) {
      throw new DeskError('budget', 'combined intake size exceeds 48 MiB');
    }
    const capture = decodeCapture(wire);
    if (capture.show !== program.id) throw new DeskError('conflict', 'capture belongs to another show');
    const location = resolve(file);
    byFingerprint.set(capture.fingerprint, toEntry(capture, location));
    verified.push({
      fingerprint: capture.fingerprint,
      logical: logicalId(capture),
      location,
    });
  }

  const catalog = buildCatalog(program, rights, [...byFingerprint.values()]);
  await saveCatalog(archiveDir, catalog);
  return {
    catalog: join(archiveDir, CATALOG_NAME),
    uid: catalog.uid,
    verified: verified.sort((a, b) => a.logical.localeCompare(b.logical)),
    merged: byFingerprint.size - verified.length,
  };
}

function finesse(files: readonly string[]): string[] {
  if (files.some(file => !file || !file.trim())) throw new DeskError('input', 'blank capture path');
  return [...new Set(files.map(file => resolve(file)))];
}

function toEntry(capture: Capture, location: string): CatalogEntry {
  return {
    fingerprint: capture.fingerprint,
    show: capture.show,
    take: capture.take,
    device: capture.device,
    revision: capture.revision,
    byteCount: capture.byteCount,
    location,
    blocks: capture.blocks.map(block => ({
      ordinal: block.ordinal,
      track: block.track,
      start: block.start,
      end: block.end,
      digest: block.digest,
      offset: block.offset,
      recordBytes: block.recordBytes,
    })),
  };
}

export async function loadCatalog(archiveDir: string): Promise<Catalog> {
  return parseCatalog(await readFile(join(archiveDir, CATALOG_NAME)));
}

async function tryLoadCatalog(archiveDir: string): Promise<Catalog | null> {
  try {
    return await loadCatalog(archiveDir);
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function saveCatalog(archiveDir: string, catalog: Catalog): Promise<void> {
  await mkdir(archiveDir, {recursive: true, mode: 0o700});
  const target = join(archiveDir, CATALOG_NAME);
  const temp = await mkdtemp(join(archiveDir, '.catalog-'));
  try {
    await writeFile(join(temp, CATALOG_NAME), encodeCatalog(catalog), {mode: 0o600});
    await rename(join(temp, CATALOG_NAME), target);
  } finally {
    await rm(temp, {recursive: true, force: true});
  }
}

export interface MigrationResult {
  uid: string;
  relocated: {fingerprint: string; location: string}[];
  stillMissing: string[];
}

/**
 * Archive migration: files may move to another medium. Each candidate is read
 * and fully verified against its archived fingerprint before the location in
 * the catalog is updated; nothing else about the sealed evidence changes.
 */
export async function migrate(archiveDir: string, searchDir: string): Promise<MigrationResult> {
  const catalog = await loadCatalog(archiveDir);
  const candidates = new Map<string, string>();
  const candidateWires = new Map<string, Buffer>();
  for (const name of await readdir(searchDir, {withFileTypes: true})) {
    if (!name.isFile()) continue;
    const path = join(searchDir, name.name);
    const wire = await readFile(path);
    candidates.set(sha(wire), path);
    candidateWires.set(sha(wire), wire);
  }
  const relocated: MigrationResult['relocated'] = [];
  const entries = catalog.entries.map(entry => {
    const match = candidates.get(entry.fingerprint);
    if (!match) {
      // The old location is no longer trustworthy until the capture is found
      // again on the new medium; surface it as missing rather than retain a
      // stale path that would only fail at read time.
      return {...entry, location: null};
    }
    const capture = decodeCapture(candidateWires.get(entry.fingerprint)!);
    if (capture.fingerprint !== entry.fingerprint) {
      throw new DeskError('conflict', 'migrated file fingerprint disagreed with its digest');
    }
    relocated.push({fingerprint: entry.fingerprint, location: resolve(match)});
    return {...entry, location: resolve(match)};
  });
  const next = buildCatalog(catalog.program, catalog.rights, entries);
  await saveCatalog(archiveDir, next);
  return {
    uid: next.uid,
    relocated,
    stillMissing: entries.filter(entry => entry.location === null).map(entry => entry.fingerprint),
  };
}

/** Explicit relocation of one capture to a known new path. */
export async function locate(archiveDir: string, fingerprint: string, newPath: string): Promise<MigrationResult> {
  const catalog = await loadCatalog(archiveDir);
  if (!isAbsolute(newPath)) throw new DeskError('input', 'new capture location must be an absolute path');
  const entries: CatalogEntry[] = [];
  let relocated: MigrationResult['relocated'] = [];
  let found = false;
  for (const entry of catalog.entries) {
    if (entry.fingerprint !== fingerprint) {
      entries.push(entry);
      continue;
    }
    found = true;
    const wire = await readFile(newPath);
    if (sha(wire) !== fingerprint) {
      throw new DeskError('conflict', 'the file at the new location is not the archived capture');
    }
    const capture = decodeCapture(wire);
    if (capture.fingerprint !== fingerprint) throw new DeskError('conflict', 'relocated capture failed verification');
    entries.push({...entry, location: resolve(newPath)});
    relocated = [{fingerprint, location: resolve(newPath)}];
  }
  if (!found) throw new DeskError('input', 'no archived capture has that fingerprint');
  const next = buildCatalog(catalog.program, catalog.rights, entries);
  await saveCatalog(archiveDir, next);
  return {
    uid: next.uid,
    relocated,
    stillMissing: entries.filter(entry => entry.location === null).map(entry => entry.fingerprint),
  };
}
