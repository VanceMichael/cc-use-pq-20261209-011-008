import type { TrackSlice } from '../capture/inventory.js';
import { DeskError, integer, type Span } from '../value.js';
import type { SignalLimits, Sound } from './program.js';

export interface Signal {
  frames: number;
  peak: number;
  peakAt: number;
  rms: number;
  clipped: number;
  leadingQuiet: number;
  trailingQuiet: number;
  lastClipped: number | null;
}

export interface SignalWindow extends Span {
  signal: Signal;
}

const QUIET = 64;
const CLIP_EDGE = 32760;

export function measure(samples: Int16Array, start: number): Signal {
  if (samples.length === 0) throw new DeskError('input', 'cannot measure an empty interval');
  let peak = 0;
  let peakAt = start;
  let energy = 0;
  let clipped = 0;
  let lastClipped: number | null = null;
  let leadingQuiet = 0;
  let trailingQuiet = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const magnitude = Math.abs(sample);
    energy += sample * sample;
    if (magnitude > peak) {
      peak = magnitude;
      peakAt = start + i;
    }
    if (magnitude >= CLIP_EDGE) {
      clipped++;
      lastClipped = start + i;
    }
    if (magnitude <= QUIET) {
      if (leadingQuiet === i) leadingQuiet++;
      trailingQuiet++;
    } else {
      trailingQuiet = 0;
    }
  }
  return {
    frames: samples.length,
    peak,
    peakAt,
    rms: Math.round(Math.sqrt(energy / samples.length)),
    clipped,
    lastClipped,
    leadingQuiet,
    trailingQuiet,
  };
}

export function segmentSignals(samples: Int16Array, start: number, width: number): SignalWindow[] {
  integer(width, 'meter window', 80, 8000);
  const entries: SignalWindow[] = [];
  for (let at = 0; at < samples.length; at += width) {
    const end = Math.min(at + width, samples.length);
    entries.push({
      start: start + at,
      end: start + end,
      signal: measure(samples.subarray(at, end), start + at),
    });
  }
  return entries;
}

export interface Preview {
  samples: Int16Array;
  mixSaturations: number;
}

export function makePreview(sound: Sound, mic: TrackSlice, bed?: TrackSlice): Preview {
  if (sound === 'mic') return {samples: mic.samples, mixSaturations: 0};
  if (!bed) throw new DeskError('coverage', 'backing track is missing');
  if (sound === 'bed') return {samples: bed.samples, mixSaturations: 0};
  if (mic.start !== bed.start || mic.end !== bed.end || mic.samples.length !== bed.samples.length) {
    throw new DeskError('coverage', 'tracks cover different frame windows');
  }
  const samples = new Int16Array(mic.samples.length);
  let mixSaturations = 0;
  for (let i = 0; i < samples.length; i++) {
    const sum = mic.samples[i]! + bed.samples[i]!;
    if (sum < -32768 || sum > 32767) mixSaturations++;
    samples[i] = Math.min(32767, Math.max(-32768, sum));
  }
  return {samples, mixSaturations};
}

export function signalIssues(
  mic: Signal,
  bed: Signal | undefined,
  output: Signal,
  limits: SignalLimits,
  mixSaturations: number,
): string[] {
  const issues: string[] = [];
  if (mic.rms < limits.minRms) issues.push('microphone-too-quiet');
  if (mic.peak > limits.maxPeak) issues.push('microphone-peak');
  if (mic.clipped > limits.maxClipped) issues.push('microphone-clipped');
  if (bed && bed.peak > limits.maxPeak) issues.push('backing-peak');
  if (bed && bed.clipped > limits.maxClipped) issues.push('backing-clipped');
  if (output.peak > limits.maxPeak) issues.push('output-peak');
  if (output.clipped > limits.maxClipped || mixSaturations > limits.maxClipped) {
    issues.push('output-clipped');
  }
  return issues;
}

export function compareSignals(a: Signal, b: Signal): {
  frames: number; peak: number; rms: number; clipped: number;
} {
  return {
    frames: b.frames - a.frames,
    peak: b.peak - a.peak,
    rms: b.rms - a.rms,
    clipped: b.clipped - a.clipped,
  };
}
