import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';

export type ErrorKind = 'format' | 'budget' | 'input' | 'coverage' | 'conflict' | 'receipt' | 'io';

export class DeskError extends Error {
  constructor(readonly kind: ErrorKind, message: string, readonly offset?: number) {
    super(message);
    this.name = 'DeskError';
  }
}

export function sha(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeskError('input', `${label} must be a record`);
  }
  return value as Record<string, unknown>;
}

export function list(value: unknown, label: string, low: number, high: number): unknown[] {
  if (!Array.isArray(value) || value.length < low || value.length > high) {
    throw new DeskError('input', `${label} must contain ${low} to ${high} entries`);
  }
  return value;
}

export function integer(value: unknown, label: string, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < low || value > high) {
    throw new DeskError('input', `${label} must be an integer from ${low} to ${high}`);
  }
  return value;
}

export function key(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(value)) {
    throw new DeskError('input', `${label} must be a lower-case identifier`);
  }
  return value;
}

export function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.trim() !== value || value === '' ||
      Buffer.byteLength(value) > maximum || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)) {
    throw new DeskError('input', `${label} must be printable text within ${maximum} bytes`);
  }
  return value;
}

export function hex(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new DeskError('input', `${label} must be a SHA-256 digest`);
  }
  return value;
}

export function flag(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new DeskError('input', `${label} must be boolean`);
  return value;
}

export function unique<T>(values: readonly T[], label: string): void {
  if (new Set(values).size !== values.length) throw new DeskError('conflict', `duplicate ${label}`);
}

export function fields(value: Record<string, unknown>, required: readonly string[], label: string): void {
  for (const name of required) {
    if (!Object.hasOwn(value, name)) throw new DeskError('input', `missing ${label} field ${name}`);
  }
  const allowed = new Set(required);
  for (const name of Object.keys(value)) {
    if (!allowed.has(name)) throw new DeskError('input', `unknown ${label} field ${name}`);
  }
}

export function json(bytes: Uint8Array, max: number, label: string): unknown {
  if (bytes.length > max) throw new DeskError('budget', `${label} exceeds ${max} bytes`);
  try {
    return JSON.parse(new TextDecoder('utf8', {fatal: true, ignoreBOM: true}).decode(bytes));
  } catch {
    throw new DeskError('input', `${label} must be valid UTF-8 JSON`);
  }
}

export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const object = record(value, 'canonical value');
  return '{' + Object.keys(object).sort().map(name =>
    JSON.stringify(name) + ':' + canonical(object[name])).join(',') + '}';
}

export interface Span { start: number; end: number }
export const MAX_FRAME = 8000 * 60 * 2;
export const MAX_CLIP = 8000 * 45;

export function span(value: unknown, label: string, high = MAX_FRAME): Span {
  const original = record(value, label);
  fields(original, ['start', 'end'], label);
  const start = integer(original.start, label + ' start', 0, high - 1);
  const end = integer(original.end, label + ' end', start + 1, high);
  return {start, end};
}

export function overlap(a: Span, b: Span): Span | undefined {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return start < end ? {start, end} : undefined;
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function order(a: Span, b: Span): number {
  return a.start - b.start || a.end - b.end;
}

export function normalize(spans: readonly Span[]): Span[] {
  const result: Span[] = [];
  for (const item of [...spans].sort(order)) {
    const last = result.at(-1);
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
    } else {
      result.push({...item});
    }
  }
  return result;
}

export function gaps(target: Span, covered: readonly Span[]): Span[] {
  const missing: Span[] = [];
  let cursor = target.start;
  for (const item of normalize(covered)) {
    const window = overlap(target, item);
    if (!window) continue;
    if (cursor < window.start) missing.push({start: cursor, end: window.start});
    cursor = window.end;
  }
  if (cursor < target.end) missing.push({start: cursor, end: target.end});
  return missing;
}
