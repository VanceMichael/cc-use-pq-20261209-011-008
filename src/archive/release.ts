import { ArchiveDesk, type ArchiveAssessment, type DamagedBlock } from './desk.js';
import { buildPackage, inspectPackage, type Package, type Receipt } from '../release/receipt.js';
import { retain } from '../release/store.js';
import { canonical, DeskError } from '../value.js';

export interface ArchiveDeliveryResult {
  directory: string;
  receipt: string;
  status: 'written' | 'retained';
  mediumReads: number;
}

export interface ArchiveDenial {
  denied: true;
  decision: ArchiveAssessment['assessment']['decision'];
  mediumReads: number;
  damaged: DamagedBlock[];
}

export interface ArchiveDelivery {
  package?: Package;
  denial?: ArchiveDenial;
  mediumReads: number;
}

/** Serve a normal request from the archive, reading only its evidence blocks. */
export async function archiveIssue(desk: ArchiveDesk, request: unknown): Promise<ArchiveDelivery> {
  const result = await desk.assess(request);
  const {decision, samples} = result.assessment;
  if (!samples) {
    return {
      denial: {denied: true, decision, mediumReads: result.mediumReads, damaged: result.damaged},
      mediumReads: result.mediumReads,
    };
  }
  return {
    package: buildPackage(decision, samples),
    mediumReads: result.mediumReads,
  };
}

export async function archiveDeliver(
  desk: ArchiveDesk,
  request: unknown,
  storeDir: string,
): Promise<ArchiveDeliveryResult | ArchiveDenial> {
  const served = await archiveIssue(desk, request);
  if (served.denial) return served.denial;
  const kept = await retain(storeDir, served.package!);
  return {...kept, mediumReads: served.mediumReads};
}

export interface ReverifyReport {
  receipt: Receipt;
  sourceConfirmed: boolean;
  mediumReads: number;
  damaged: DamagedBlock[];
  replayable: boolean;
  failure: string | null;
}

/**
 * Re-check an existing receipt against the archive. The receipt pins the
 * exact capture fingerprint, so same-numbered different-content material can
 * never hijack the replay. Only the blocks named by the receipt are read.
 */
export async function reverify(desk: ArchiveDesk, receiptBytes: Uint8Array, wav: Buffer): Promise<ReverifyReport> {
  const receipt = inspectPackage(receiptBytes, wav);
  if (receipt.program !== desk.programFingerprint || receipt.rights !== desk.rightsFingerprint) {
    throw new DeskError('receipt', 'source documents do not match the receipt');
  }
  const result = await desk.assess(receipt.request, receipt.take.capture);
  const replay = result.assessment;
  let replayable = false;
  let failure: string | null = null;
  if (replay.samples) {
    const rebuilt = buildPackage(replay.decision, replay.samples);
    replayable = rebuilt.receipt.uid === receipt.uid && rebuilt.wav.equals(wav);
    if (!replayable) failure = 'frozen source evidence cannot reproduce the receipt';
  } else {
    failure = replay.decision.reasons.join(',') || 'request cannot be replayed';
  }
  return {
    receipt,
    sourceConfirmed: replayable,
    mediumReads: result.mediumReads,
    damaged: result.damaged,
    replayable,
    failure,
  };
}

export function encodeReceipt(receipt: Receipt): Buffer {
  return Buffer.from(canonical(receipt));
}
