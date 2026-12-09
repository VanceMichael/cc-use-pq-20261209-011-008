import { decisionId, type Desk, type Decision, type Evidence } from '../stage/desk.js';
import { measure, type Signal } from '../stage/meter.js';
import { readRequest, type ClipRequest } from '../stage/program.js';
import {
  canonical, DeskError, fields, hex, integer, json, key, list, MAX_CLIP, record, sha, span,
} from '../value.js';
import { fromWave, MAX_WAVE_BYTES, toWave } from './wave.js';

export const MAX_RECEIPT_BYTES = 1024 * 1024;

export interface Receipt {
  version: 1;
  uid: string;
  program: string;
  rights: string;
  request: ClipRequest;
  verdict: string;
  take: {id: string; device: string; revision: number; capture: string};
  evidence: Evidence[];
  output: Signal;
  permissions: string[];
  waveform: {bytes: number; hash: string};
}

export interface Package {
  receipt: Receipt;
  wav: Buffer;
}

function signal(raw: unknown): Signal {
  const value = record(raw, 'signal');
  fields(value, ['frames','peak','peakAt','rms','clipped','lastClipped','leadingQuiet','trailingQuiet'], 'signal');
  const frames = integer(value.frames, 'signal frames', 1, MAX_CLIP);
  const peak = integer(value.peak, 'peak', 0, 32768);
  const clipped = integer(value.clipped, 'clipped frames', 0, frames);
  const lastClipped = value.lastClipped === null ? null : integer(value.lastClipped, 'last clipped', 0, 959999);
  if ((lastClipped === null) !== (clipped === 0)) throw new DeskError('receipt', 'inconsistent clipping summary');
  return {
    frames,
    peak,
    peakAt: integer(value.peakAt, 'peak frame', 0, 959999),
    rms: integer(value.rms, 'rms', 0, peak),
    clipped,
    lastClipped,
    leadingQuiet: integer(value.leadingQuiet, 'leading quiet frames', 0, frames),
    trailingQuiet: integer(value.trailingQuiet, 'trailing quiet frames', 0, frames),
  };
}

function evidence(raw: unknown): Evidence {
  const value = record(raw, 'track evidence');
  fields(value, ['track', 'signal', 'proofs'], 'track evidence');
  if (value.track !== 'mic' && value.track !== 'bed') throw new DeskError('receipt', 'unknown evidence track');
  return {
    track: value.track,
    signal: signal(value.signal),
    proofs: list(value.proofs, 'block proofs', 1, 4096).map(rawProof => {
      const p = record(rawProof, 'block proof');
      fields(p, ['start', 'end', 'capture', 'block', 'ordinal'], 'block proof');
      return {
        ...span({start:p.start, end:p.end}, 'proof interval'),
        capture: hex(p.capture, 'proof capture'),
        block: hex(p.block, 'sample block'),
        ordinal: integer(p.ordinal, 'block ordinal', 0, 4095),
      };
    }),
  };
}

function payload(decision: Decision, wav: Buffer): Omit<Receipt, 'uid'> {
  if (!decision.accepted || !decision.capture || !decision.output) {
    throw new DeskError('receipt', 'a clip may only be delivered with an accepted decision');
  }
  return {
    version: 1,
    program: decision.program,
    rights: decision.rights,
    request: decision.request,
    verdict: decisionId(decision),
    take: {id: decision.take, device: decision.device, revision: decision.revision, capture: decision.capture},
    evidence: decision.evidence,
    output: decision.output,
    permissions: decision.use.allowances,
    waveform: {bytes: wav.length, hash: sha(wav)},
  };
}

export function buildPackage(decision: Decision, samples: Int16Array): Package {
  const wav = toWave(samples);
  const body = payload(decision, wav);
  const receipt = {...body, uid: sha(canonical(body))};
  if (Buffer.byteLength(canonical(receipt)) > MAX_RECEIPT_BYTES) {
    throw new DeskError('budget', 'proof record exceeds the receipt byte limit');
  }
  return {receipt, wav};
}

export function issue(desk: Desk, request: unknown): Package | {denied: Decision} {
  const {decision, samples} = desk.assess(request);
  if (!samples) return {denied: decision};
  return buildPackage(decision, samples);
}

export function parseReceipt(bytes: Uint8Array): Receipt {
  const raw = record(json(bytes, MAX_RECEIPT_BYTES, 'receipt'), 'receipt');
  fields(raw, ['version','uid','program','rights','request','verdict','take','evidence','output','permissions','waveform'], 'receipt');
  if (raw.version !== 1) throw new DeskError('receipt', 'unsupported receipt version');
  const take = record(raw.take, 'receipt take');
  fields(take, ['id','device','revision','capture'], 'receipt take');
  const waveform = record(raw.waveform, 'waveform');
  fields(waveform, ['bytes','hash'], 'waveform');
  const uid = hex(raw.uid, 'receipt ID');
  const body: Omit<Receipt, 'uid'> = {
    version: 1,
    program: hex(raw.program, 'program digest'),
    rights: hex(raw.rights, 'rights digest'),
    request: readRequest(raw.request),
    verdict: hex(raw.verdict, 'decision digest'),
    take: {
      id: key(take.id, 'take id'), device: key(take.device, 'device'),
      revision: integer(take.revision, 'revision', 1, 65535),
      capture: hex(take.capture, 'capture digest'),
    },
    evidence: list(raw.evidence, 'track evidence', 1, 2).map(evidence),
    output: signal(raw.output),
    permissions: list(raw.permissions, 'permissions', 1, 512).map(id => key(id, 'permission')),
    waveform: {
      bytes: integer(waveform.bytes, 'waveform size', 46, MAX_WAVE_BYTES),
      hash: hex(waveform.hash, 'waveform digest'),
    },
  };
  if (uid !== sha(canonical(body))) throw new DeskError('receipt', 'receipt digest mismatch');
  return {...body, uid};
}

function verifyTrack(item: Evidence, receipt: Receipt): void {
  const {request, take} = receipt;
  if (item.signal.frames !== request.end - request.start ||
      item.signal.peakAt < request.start || item.signal.peakAt >= request.end ||
      (item.signal.lastClipped !== null &&
        (item.signal.lastClipped < request.start || item.signal.lastClipped >= request.end))) {
    throw new DeskError('receipt', 'track summary does not match the requested interval');
  }
  let cursor = request.start;
  for (const piece of item.proofs) {
    if (piece.capture !== take.capture || piece.start !== cursor || piece.end > request.end) {
      throw new DeskError('receipt', 'track proofs do not describe consecutive samples of the declared take');
    }
    cursor = piece.end;
  }
  if (cursor !== request.end) throw new DeskError('receipt', 'track proofs leave an uncovered suffix');
}

export function inspectPackage(receiptBytes: Uint8Array, wav: Buffer): Receipt {
  const receipt = parseReceipt(receiptBytes);
  if (wav.length !== receipt.waveform.bytes || sha(wav) !== receipt.waveform.hash) {
    throw new DeskError('receipt', 'waveform does not match the receipt');
  }
  const samples = fromWave(wav);
  if (samples.length !== receipt.request.end - receipt.request.start ||
      canonical(measure(samples, receipt.request.start)) !== canonical(receipt.output)) {
    throw new DeskError('receipt', 'waveform and declared output measurement disagree');
  }
  if (receipt.evidence[0]?.track !== 'mic' ||
      (receipt.evidence.length > 1 && receipt.evidence[1]?.track !== 'bed') ||
      (receipt.request.sound !== 'mic' && receipt.evidence.length !== 2)) {
    throw new DeskError('receipt', 'receipt does not cover the declared tracks');
  }
  for (const slice of receipt.evidence) verifyTrack(slice, receipt);
  return receipt;
}

export function confirmSource(desk: Desk, receiptBytes: Uint8Array, wav: Buffer): Receipt {
  const original = inspectPackage(receiptBytes, wav);
  if (original.program !== desk.programFingerprint || original.rights !== desk.rightsFingerprint) {
    throw new DeskError('receipt', 'source documents do not match the receipt');
  }
  const replay = issue(desk, original.request);
  if ('denied' in replay || replay.receipt.uid !== original.uid || !replay.wav.equals(wav)) {
    throw new DeskError('receipt', 'frozen source evidence cannot reproduce the receipt');
  }
  return original;
}
