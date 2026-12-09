import {
  Inventory, takeSlice, type BlockProof, type TakeInventory, type TrackSlice,
} from '../capture/inventory.js';
import type { Track } from '../capture/pulse.js';
import { canonical, DeskError, sha, type Span } from '../value.js';
import { compareSignals, makePreview, measure, signalIssues, type Signal } from './meter.js';
import { locate, programId, readProgram, readRequest, tracksFor, type ClipRequest, type Cue, type Program } from './program.js';
import { readRights, rightsId, ruleOn, type RightResult, type Rights } from './rights.js';

export interface TrackProblem {
  track: Track;
  gaps: Span[];
  conflicts: Span[];
}

export interface Evidence {
  track: Track;
  signal: Signal;
  proofs: BlockProof[];
}

export interface Decision {
  accepted: boolean;
  request: ClipRequest;
  show: string;
  edition: string;
  program: string;
  rights: string;
  cue: string;
  take: string;
  device: string;
  revision: number;
  capture: string | null;
  coverage: TrackProblem[];
  evidence: Evidence[];
  output: Signal | null;
  mixSaturations: number;
  use: RightResult;
  reasons: string[];
}

export interface Assessment {
  decision: Decision;
  samples?: Int16Array;
}

interface Taking {
  mic?: TrackSlice;
  bed?: TrackSlice;
  defects: TrackProblem[];
}

export function bindTracks(
  cue: Cue,
  request: ClipRequest,
  entry: TakeInventory | undefined,
): Taking {
  const result: Taking = {defects: []};
  for (const track of tracksFor(cue, request.sound)) {
    if (!entry) {
      result.defects.push({track, gaps: [{start: request.start, end: request.end}], conflicts: []});
      continue;
    }
    const slice = takeSlice(entry, track, request);
    if (!slice.ok) {
      result.defects.push({track, gaps: slice.gaps, conflicts: slice.conflicts});
      continue;
    }
    result[track] = slice.slice;
  }
  return result;
}

function evidenceFor(slice: TrackSlice): Evidence {
  return {track: slice.track, signal: measure(slice.samples, slice.start), proofs: slice.proofs};
}

/**
 * Pure verdict assembly shared by the fully-loaded Desk and the sparse
 * archive desk: coverage, rights and signal rules are evaluated identically.
 */
export function assembleDecision(
  program: Program,
  rights: Rights,
  programFingerprint: string,
  rightsFingerprint: string,
  request: ClipRequest,
  cue: Cue,
  entry: TakeInventory | undefined,
  extraReasons: readonly string[] = [],
): Assessment {
  const {mic, bed, defects} = bindTracks(cue, request, entry);
  const use = ruleOn(rights, cue, request);
  const reasons: string[] = [];
  if (!entry) reasons.push('capture-missing');
  for (const defect of defects) {
    if (defect.gaps.length) reasons.push(defect.track + '-gap');
    if (defect.conflicts.length) reasons.push(defect.track + '-overlap');
  }
  if (use.missing.length) reasons.push('use-uncovered');
  if (use.held.length) reasons.push('use-held');

  const micEvidence = mic && evidenceFor(mic);
  const bedEvidence = bed && evidenceFor(bed);
  const evidence = [micEvidence, bedEvidence].filter((item): item is Evidence => item !== undefined);
  const preview = mic && !defects.length ? makePreview(request.sound, mic, bed) : undefined;
  const output = preview ? measure(preview.samples, request.start) : null;
  if (output && micEvidence && preview) {
    reasons.push(...signalIssues(micEvidence.signal, bedEvidence?.signal, output, cue.limits, preview.mixSaturations));
  }
  reasons.push(...extraReasons);
  const decision: Decision = {
    accepted: !reasons.length,
    request,
    show: program.id,
    edition: program.edition,
    program: programFingerprint,
    rights: rightsFingerprint,
    cue: cue.id,
    take: cue.take,
    device: cue.device,
    revision: cue.revision,
    capture: entry?.capture ?? null,
    coverage: defects,
    evidence,
    output,
    mixSaturations: preview?.mixSaturations ?? 0,
    use,
    reasons,
  };
  return decision.accepted && preview ? {decision, samples: preview.samples} : {decision};
}

export class Desk {
  readonly program: Program;
  readonly rights: Rights;
  readonly inventory: Inventory;
  readonly programFingerprint: string;
  readonly rightsFingerprint: string;

  constructor(programData: unknown, rightsData: unknown, files: readonly Buffer[]) {
    this.program = readProgram(programData);
    this.rights = readRights(rightsData);
    if (this.program.id !== this.rights.show || this.program.edition !== this.rights.edition) {
      throw new DeskError('conflict', 'rights refer to a different program edition');
    }
    this.inventory = new Inventory(this.program.id, files);
    this.programFingerprint = programId(this.program);
    this.rightsFingerprint = rightsId(this.rights);
  }

  assess(raw: unknown): Assessment {
    const request = readRequest(raw);
    const cue = locate(this.program, request);
    const entry = this.inventory.get(cue.take, cue.device, cue.revision);
    return assembleDecision(this.program, this.rights, this.programFingerprint,
      this.rightsFingerprint, request, cue, entry);
  }

  readInventory(): {
    clips: {cue: string; take: string; device: string; revision: number; available: boolean}[];
    captures: ReturnType<Inventory['summary']>;
  } {
    return {
      clips: this.program.cues.map(cue => ({
        cue: cue.id, take: cue.take, device: cue.device, revision: cue.revision,
        available: !!this.inventory.get(cue.take, cue.device, cue.revision),
      })),
      captures: this.inventory.summary(),
    };
  }
}

export function decisionId(decision: Decision): string {
  return sha(canonical(decision));
}

export function compareDecisions(a: Decision, b: Decision): {
  releaseChanged: boolean;
  captureChanged: boolean;
  outputDelta: ReturnType<typeof compareSignals> | null;
  resolved: string[];
  introduced: string[];
} {
  if (a.show !== b.show || canonical(a.request) !== canonical(b.request)) {
    throw new DeskError('input', 'reassessment must address the same request and show');
  }
  return {
    releaseChanged: a.accepted !== b.accepted,
    captureChanged: a.capture !== b.capture,
    outputDelta: a.output && b.output ? compareSignals(a.output, b.output) : null,
    resolved: a.reasons.filter(issue => !b.reasons.includes(issue)),
    introduced: b.reasons.filter(issue => !a.reasons.includes(issue)),
  };
}
