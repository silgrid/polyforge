export type RequestOutcome = 'done' | 'failed' | 'timeout' | 'aborted';
export type StreamEnd = 'timeout' | 'host' | 'error' | 'page';

export const requestSampleCount = 30;

type Ticket = { method: string; route: string; startedAt: number };

const inFlight = new Set<Ticket>();
const totals = { done: 0, failed: 0, timedOut: 0 };
const samples: number[] = [];

const apiSegment = /^[a-z0-9-]{1,32}$/;

/** Never an id, a file path or a query. */
export function routeOf(path: string): string {
  try {
    const [, api, segment] = new URL(path, 'http://page.invalid').pathname.split('/');
    return api === 'api' && segment !== undefined && apiSegment.test(segment) ? `/api/${segment}` : 'other';
  } catch { return 'other'; }
}

export function fetchEnd(signal: AbortSignal | null | undefined): RequestOutcome {
  if (!signal?.aborted) return 'failed';
  return (signal.reason as Error | undefined)?.name === 'TimeoutError' ? 'timeout' : 'aborted';
}

export function noteRequestStart(method: string, path: string): Ticket {
  const ticket = { method: method.toUpperCase().slice(0, 8), route: routeOf(path), startedAt: Date.now() };
  inFlight.add(ticket);
  return ticket;
}

export function noteRequestEnd(ticket: Ticket, outcome: RequestOutcome) {
  if (!inFlight.delete(ticket)) return;
  if (outcome === 'done') {
    totals.done++;
    samples.push(Math.max(0, Date.now() - ticket.startedAt));
    if (samples.length > requestSampleCount) samples.shift();
  } else if (outcome === 'failed') totals.failed++;
  else if (outcome === 'timeout') totals.timedOut++;
}

export function trackedFetch(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const ticket = noteRequestStart(init?.method ?? (input instanceof Request ? input.method : 'GET'),
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    let outcome: RequestOutcome = 'failed';
    try {
      const response = await send(input, init);
      outcome = 'done';
      return response;
    } catch (error) {
      outcome = fetchEnd(init?.signal ?? (input instanceof Request ? input.signal : undefined));
      throw error;
    } finally { noteRequestEnd(ticket, outcome); }
  };
}

export type PageStreamDebug = {
  createdAt: number; openedAt: number | null; lastFrameAt: number | null; frames: number; heartbeats: number;
  watches: number; terminals: number; id: string | null; ended: boolean;
};
export type WorkstationDebug = {
  streamDown: boolean; reopenAttempt: number; reopenDueAt: number | null; hasStream: boolean;
  watches: { id: string; ready: boolean; readyAt: number | null }[]; terminals: number;
};

// Held weakly, so a dropped stream is not kept alive here.
let stream: WeakRef<{ debug(): PageStreamDebug }> | undefined;
let workstation: WeakRef<{ debug(): WorkstationDebug | undefined }> | undefined;
let lastEnd: { reason: StreamEnd; at: number } | undefined;
const streamEnds: Record<StreamEnd, number> = { timeout: 0, host: 0, error: 0, page: 0 };
export type Outage = { at: number; ms: number | null; sources: string[] };
const outages: Outage[] = [];
const maxOutages = 20;

export function noteConnection(down: boolean, sources: readonly string[], at = Date.now()) {
  const open = outages.at(-1)?.ms === null ? outages.at(-1) : undefined;
  if (down && !open) {
    outages.push({ at, ms: null, sources: [...sources] });
    if (outages.length > maxOutages) outages.shift();
  } else if (down && open) {
    for (const source of sources) if (!open.sources.includes(source)) open.sources.push(source);
  } else if (open) open.ms = Math.max(0, at - open.at);
}

export function notePageStream(current: { debug(): PageStreamDebug }) {
  stream = new WeakRef(current);
}

export function noteStreamEnd(reason: StreamEnd) {
  lastEnd = { reason, at: Date.now() };
  streamEnds[reason]++;
}

export function noteWorkstation(current: { debug(): WorkstationDebug | undefined }) {
  workstation = new WeakRef(current);
}

type VisibilityDocument = { visibilityState: string; addEventListener(type: 'visibilitychange', listener: () => void): void };
const pageDocument = () => (globalThis as { document?: VisibilityDocument }).document;

const visibility = { trackingSince: null as number | null, lastHiddenAt: null as number | null, hiddenCount: 0 };

function recordVisibility() {
  if (pageDocument()?.visibilityState !== 'hidden') return;
  visibility.lastHiddenAt = Date.now();
  visibility.hiddenCount++;
}

export function startVisibilityTracking() {
  const page = pageDocument();
  if (visibility.trackingSince !== null || !page) return;
  visibility.trackingSince = Date.now();
  page.addEventListener('visibilitychange', recordVisibility);
}

export type PageDebug = {
  at: number;
  requests: {
    inFlight: { method: string; route: string; startedAt: number }[];
    done: number; failed: number; timedOut: number;
    samples: number[];
  };
  stream: PageStreamDebug | null;
  lastEnd: { reason: StreamEnd; at: number } | null;
  streamEnds: Record<StreamEnd, number>;
  outages: Outage[];
  workstation: WorkstationDebug | null;
  visibility: { hidden: boolean; trackingSince: number | null; lastHiddenAt: number | null; hiddenCount: number };
};

export function readPageDebug(): PageDebug {
  return {
    at: Date.now(),
    requests: {
      inFlight: [...inFlight].map(({ method, route, startedAt }) => ({ method, route, startedAt })),
      ...totals, samples: [...samples],
    },
    stream: stream?.deref()?.debug() ?? null,
    lastEnd: lastEnd ? { ...lastEnd } : null,
    streamEnds: { ...streamEnds },
    outages: outages.map(outage => ({ ...outage, sources: [...outage.sources] })),
    workstation: workstation?.deref()?.debug() ?? null,
    visibility: { hidden: pageDocument()?.visibilityState === 'hidden', ...visibility },
  };
}
