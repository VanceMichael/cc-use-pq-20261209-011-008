import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lstat } from 'node:fs/promises';
import { decodeCapture, MAX_CAPTURE_BYTES } from './capture/pulse.js';
import { readBounded, readPackage, readReceiptFolder, auditStore, retain } from './release/store.js';
import { issue } from './release/receipt.js';
import { Desk, compareDecisions } from './stage/desk.js';
import { reviewSlate } from './stage/slate.js';
import { loadCatalog, intake as runIntake, migrate as runMigrate, locate as runLocate } from './archive/intake.js';
import { CATALOG_NAME } from './archive/catalog.js';
import { ArchiveDesk } from './archive/desk.js';
import { archiveDeliver, reverify } from './archive/release.js';
import { DeskError, fields, json, list, record, text, unique } from './value.js';

const MAX_JSON = 512 * 1024;
const MAX_COMBINED_CAPTURES = 48 * 1024 * 1024;

const help = {
  usage: 'npm run stage -- <command> [arguments]',
  commands: [
    'inspect <capture>',
    'inventory <case>',
    'review <case|archive> <request>',
    'slate <case> <requests>',
    'compare <previous-case> <current-case> <request>',
    'deliver <case|archive> <request> <folder>',
    'verify <receipt-folder> [case|archive]',
    'audit <folder>',
    'intake <archive> <case> <capture> [capture...]',
    'migrate <archive> <new-media-dir>',
    'locate <archive> <capture-fingerprint> <new-path>',
  ],
};

async function isArchive(first: string): Promise<boolean> {
  try {
    const stat = await lstat(first);
    if (!stat.isDirectory()) return false;
    await lstat(join(first, CATALOG_NAME));
    return true;
  } catch {
    return false;
  }
}

async function readJson(file: string): Promise<unknown> {
  return json(await readBounded(file, MAX_JSON), MAX_JSON, 'document');
}

async function openCase(file: string): Promise<Desk> {
  const data = record(await readJson(file), 'case');
  fields(data, ['program','rights','captures'], 'case');
  const dir = dirname(resolve(file));
  const files = list(data.captures, 'capture paths', 0, 24).map(raw => resolve(dir, text(raw, 'capture path', 250)));
  unique(files, 'capture path');
  const loaded: Buffer[] = [];
  let combined = 0;
  for (const source of files) {
    const bytes = await readBounded(source, MAX_CAPTURE_BYTES);
    combined += bytes.length;
    if (combined > MAX_COMBINED_CAPTURES) throw new DeskError('budget', 'combined capture size exceeds limit');
    loaded.push(bytes);
  }
  return new Desk(data.program, data.rights, loaded);
}

function count(args: string[], min: number, max = min): void {
  if (args.length < min || args.length > max || args.some(arg => !arg.trim())) {
    throw new DeskError('input', 'unexpected command arguments');
  }
}

export async function command(name: string, args: string[]): Promise<{data: unknown; denied?: boolean}> {
  switch (name) {
    case 'help':
    case '--help':
      count(args, 0);
      return {data: help};
    case 'inspect': {
      count(args, 1);
      const file = decodeCapture(await readBounded(args[0]!, MAX_CAPTURE_BYTES));
      return {data: {
        ...file,
        blocks: file.blocks.map(({samples, ...block}) => ({...block, frames: samples.length})),
      }};
    }
    case 'inventory': {
      count(args, 1);
      const desk = await openCase(args[0]!);
      return {data: desk.readInventory()};
    }
    case 'review': {
      count(args, 2);
      const request = await readJson(args[1]!);
      if (await isArchive(args[0]!)) {
        const desk = new ArchiveDesk(await loadCatalog(args[0]!));
        const result = await desk.assess(request);
        return {
          data: {...result.assessment.decision, mediumReads: result.mediumReads,
            damaged: result.damaged, selectedCapture: result.selectedCapture},
          denied: !result.assessment.decision.accepted,
        };
      }
      const desk = await openCase(args[0]!);
      const {decision} = desk.assess(request);
      return {data: decision, denied: !decision.accepted};
    }
    case 'slate': {
      count(args, 2);
      const desk = await openCase(args[0]!);
      const slate = reviewSlate(desk, await readJson(args[1]!));
      return {data: slate, denied: slate.blocked > 0};
    }
    case 'compare': {
      count(args, 3);
      const request = await readJson(args[2]!);
      const before = await openCase(args[0]!);
      const after = await openCase(args[1]!);
      const a = before.assess(request).decision;
      const b = after.assess(request).decision;
      return {data: {previous: a, current: b, delta: compareDecisions(a, b)}};
    }
    case 'deliver': {
      count(args, 3);
      const request = await readJson(args[1]!);
      if (await isArchive(args[0]!)) {
        const desk = new ArchiveDesk(await loadCatalog(args[0]!));
        const outcome = await archiveDeliver(desk, request, args[2]!);
        if ('denied' in outcome) {
          return {
            data: {denied: outcome.decision, mediumReads: outcome.mediumReads, damaged: outcome.damaged},
            denied: true,
          };
        }
        return {data: outcome};
      }
      const desk = await openCase(args[0]!);
      const item = issue(desk, request);
      if ('denied' in item) return {data: item.denied, denied: true};
      return {data: await retain(args[2]!, item)};
    }
    case 'verify': {
      count(args, 1, 2);
      if (args.length === 2 && await isArchive(args[1]!)) {
        const desk = new ArchiveDesk(await loadCatalog(args[1]!));
        const {receiptBytes, wav} = await readReceiptFolder(args[0]!);
        const report = await reverify(desk, receiptBytes, wav);
        return {data: {...report, sourceConfirmed: report.sourceConfirmed}};
      }
      const desk = args.length === 2 ? await openCase(args[1]!) : undefined;
      return {data: {sourceConfirmed: !!desk, receipt: await readPackage(args[0]!, desk)}};
    }
    case 'intake': {
      count(args, 3, 26);
      const caseData = record(await readJson(args[1]!), 'case');
      fields(caseData, ['program', 'rights', 'captures'], 'case');
      const result = await runIntake(args[0]!, caseData.program, caseData.rights, args.slice(2));
      return {data: result};
    }
    case 'migrate': {
      count(args, 2);
      return {data: await runMigrate(args[0]!, args[1]!)};
    }
    case 'locate': {
      count(args, 3);
      return {data: await runLocate(args[0]!, args[1]!, args[2]!)};
    }
    case 'audit': {
      count(args, 1);
      const audit = await auditStore(args[0]!);
      return {data: audit, denied: !!audit.damaged.length};
    }
    default:
      throw new DeskError('input', 'unknown command');
  }
}

async function run(): Promise<void> {
  const [name = 'help', ...args] = process.argv.slice(2);
  try {
    const result = await command(name, args);
    console.log(JSON.stringify(result.data, null, 2));
    if (result.denied) process.exitCode = 3;
  } catch (error) {
    const info = error instanceof DeskError
      ? {kind: error.kind, error: error.message, offset: error.offset}
      : {kind: 'io', error: error instanceof Error ? error.message : String(error)};
    console.error(JSON.stringify(info));
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
