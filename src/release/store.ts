import { constants } from 'node:fs';
import {
  lstat, mkdir, mkdtemp, open, readdir, rename, rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { canonical, DeskError, hex } from '../value.js';
import { confirmSource, inspectPackage, MAX_RECEIPT_BYTES, type Package, type Receipt } from './receipt.js';
import { MAX_WAVE_BYTES } from './wave.js';
import type { Desk } from '../stage/desk.js';

const RECEIPT = 'receipt.json';
const WAVE = 'excerpt.wav';

function ioCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}

export async function readBounded(file: string, max: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new DeskError('input', 'expected a regular file');
    if (stat.size > max) throw new DeskError('budget', `file exceeds ${max} bytes`);
    const result = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < result.length;) {
      const read = await handle.read(result, offset, result.length - offset, offset);
      if (!read.bytesRead) throw new DeskError('input', 'file shortened while reading');
      offset += read.bytesRead;
    }
    const probe = await handle.read(Buffer.alloc(1), 0, 1, result.length);
    if (probe.bytesRead) throw new DeskError('budget', 'file grew while reading');
    const final = await handle.stat();
    if (stat.mtimeMs !== final.mtimeMs || stat.ctimeMs !== final.ctimeMs) {
      throw new DeskError('input', 'file changed while reading');
    }
    return result;
  } finally {
    await handle.close();
  }
}

async function writeExclusive(file: string, bytes: Buffer): Promise<void> {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function flushDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readFolder(dir: string): Promise<{receiptBytes: Buffer; wav: Buffer}> {
  if (!(await lstat(dir)).isDirectory()) throw new DeskError('receipt', 'expected a real receipt directory');
  const files = (await readdir(dir)).sort();
  if (files.length !== 2 || files[0] !== WAVE || files[1] !== RECEIPT) {
    throw new DeskError('receipt', 'receipt directory does not contain exactly the declared files');
  }
  const [receiptBytes, wav] = await Promise.all([
    readBounded(join(dir, RECEIPT), MAX_RECEIPT_BYTES),
    readBounded(join(dir, WAVE), MAX_WAVE_BYTES),
  ]);
  return {receiptBytes, wav};
}

export async function readReceiptFolder(dir: string): Promise<{receiptBytes: Buffer; wav: Buffer}> {
  return readFolder(dir);
}

export async function readPackage(dir: string, desk?: Desk): Promise<Receipt> {
  const {receiptBytes, wav} = await readFolder(dir);
  return desk ? confirmSource(desk, receiptBytes, wav) : inspectPackage(receiptBytes, wav);
}

export async function retain(root: string, item: Package): Promise<{
  directory: string; receipt: string; status: 'written' | 'retained';
}> {
  const encoded = Buffer.from(canonical(item.receipt));
  const verified = inspectPackage(encoded, item.wav);
  const directory = join(root, hex(verified.uid, 'receipt directory'));
  await mkdir(root, {recursive: true, mode: 0o700});
  if (!(await lstat(root)).isDirectory()) throw new DeskError('receipt', 'store root must be a real directory');
  try {
    const old = await readPackage(directory);
    if (old.uid !== verified.uid) throw new DeskError('conflict', 'directory contains a different receipt');
    return {directory, receipt: verified.uid, status: 'retained'};
  } catch (error) {
    if (ioCode(error) !== 'ENOENT') throw error;
  }

  const temp = await mkdtemp(join(root, '.incoming-'));
  try {
    await writeExclusive(join(temp, WAVE), item.wav);
    await writeExclusive(join(temp, RECEIPT), encoded);
    await flushDirectory(temp);
    try {
      await rename(temp, directory);
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(ioCode(error) ?? '')) throw error;
      const old = await readPackage(directory);
      if (old.uid !== verified.uid) throw new DeskError('conflict', 'another receipt occupied the destination');
      return {directory, receipt: verified.uid, status: 'retained'};
    }
    await flushDirectory(root);
    return {directory, receipt: verified.uid, status: 'written'};
  } finally {
    await rm(temp, {recursive: true, force: true});
  }
}

export async function auditStore(root: string): Promise<{
  verified: string[]; damaged: {id: string; issue: string}[]; pending: number;
}> {
  const verified: string[] = [];
  const damaged: {id: string; issue: string}[] = [];
  let pending = 0;
  for (const name of (await readdir(root)).sort()) {
    if (name.startsWith('.incoming-')) {
      pending++;
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    try {
      const receipt = await readPackage(join(root, name));
      if (receipt.uid !== name) throw new DeskError('receipt', 'directory name differs from receipt ID');
      verified.push(name);
    } catch (error) {
      damaged.push({id: name, issue: error instanceof Error ? error.message : String(error)});
    }
  }
  return {verified, damaged, pending};
}
