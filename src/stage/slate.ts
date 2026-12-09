import { Desk, decisionId, type Decision } from './desk.js';
import { readRequest, type ClipRequest, type Outlet } from './program.js';
import { DeskError, fields, key, list, normalize, record, unique, type Span } from '../value.js';

const MAX_SLATE_FRAMES = 8000 * 180;

export interface SummaryItem {
  id: string;
  outlet: Outlet;
  cue: string;
  accepted: boolean;
  decision: string;
  reasons: string[];
  capture: string | null;
}

export interface Slate {
  show: string;
  edition: string;
  slate: string;
  accepted: number;
  blocked: number;
  items: SummaryItem[];
  byOutlet: {outlet: Outlet; accepted: number; blocked: number; durations: Span[]}[];
  byProblem: {reason: string; requests: string[]}[];
}

interface OutletSummary {
  accepted: number;
  blocked: number;
  intervals: Span[];
}

function item(decision: Decision): SummaryItem {
  return {
    id: decision.request.id,
    outlet: decision.request.outlet,
    cue: decision.cue,
    accepted: decision.accepted,
    decision: decisionId(decision),
    reasons: decision.reasons,
    capture: decision.capture,
  };
}

function reviewAll(desk: Desk, requests: readonly ClipRequest[]): Pick<Slate, 'items' | 'byOutlet' | 'byProblem'> {
  const destinations = new Map<Outlet, OutletSummary>();
  const problems = new Map<string, string[]>();
  const items: SummaryItem[] = [];
  for (const request of requests) {
    const assessment = desk.assess(request).decision;
    items.push(item(assessment));
    const destination = destinations.get(request.outlet) ?? {accepted: 0, blocked: 0, intervals: []};
    if (assessment.accepted) {
      destination.accepted++;
      destination.intervals.push({start: request.start, end: request.end});
    } else {
      destination.blocked++;
    }
    destinations.set(request.outlet, destination);
    for (const issue of assessment.reasons) {
      const matches = problems.get(issue) ?? [];
      matches.push(request.id);
      problems.set(issue, matches);
    }
  }
  return {
    items,
    byOutlet: [...destinations.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([outlet, summary]) => ({
      outlet,
      accepted: summary.accepted,
      blocked: summary.blocked,
      durations: normalize(summary.intervals),
    })),
    byProblem: [...problems.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([reason, requests]) => ({
      reason, requests,
    })),
  };
}

export function reviewSlate(desk: Desk, raw: unknown): Slate {
  const data = record(raw, 'slate');
  fields(data, ['id', 'requests'], 'slate');
  const id = key(data.id, 'slate id');
  const requests = list(data.requests, 'slate requests', 1, 96).map(readRequest);
  unique(requests.map(request => request.id), 'request id');
  const frames = requests.reduce((total, request) => total + request.end - request.start, 0);
  if (frames > MAX_SLATE_FRAMES) {
    throw new DeskError('budget', 'combined requested lengths exceed three minutes');
  }
  const report = reviewAll(desk, requests);
  const accepted = report.items.filter(entry => entry.accepted).length;
  return {
    show: desk.program.id,
    edition: desk.program.edition,
    slate: id,
    accepted,
    blocked: requests.length - accepted,
    ...report,
  };
}
