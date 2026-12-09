import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeCapture, MAX_CAPTURE_BYTES } from './capture/pulse.js';
import { readBounded, readPackage, auditStore, retain } from './release/store.js';
import { issue } from './release/receipt.js';
import { Desk, compareDecisions } from './stage/desk.js';
import { reviewSlate } from './stage/slate.js';
import { DeskError, fields, json, list, record, text, unique } from './value.js';

const MAX_JSON = 512 * 1024;

const help = {
  usage: 'npm run stage -- <command> [arguments]',
  commands: [
    'inspect <capture>',
    'inventory <case>',
    'review <case> <request>',
    'slate <case> <requests>',
    'compare <previous-case> <current-case> <request>',
    'deliver <case> <request> <folder>',
    'verify <receipt-folder> [case]',
    'audit <folder>',
  ],
};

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
    if (combined > 32 * 1024 * 1024) throw new DeskError('budget', 'combined capture size exceeds limit');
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
      const desk = await openCase(args[0]!);
      const {decision} = desk.assess(await readJson(args[1]!));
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
      const desk = await openCase(args[0]!);
      const item = issue(desk, await readJson(args[1]!));
      if ('denied' in item) return {data: item.denied, denied: true};
      return {data: await retain(args[2]!, item)};
    }
    case 'verify': {
      count(args, 1, 2);
      const desk = args.length === 2 ? await openCase(args[1]!) : undefined;
      return {data: {sourceConfirmed: !!desk, receipt: await readPackage(args[0]!, desk)}};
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
