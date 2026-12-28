// What this page knows about its own connections to its host, for the 调试 panel (host/debug/;
// apps/desktop/README.md「调试面板」). Bookkeeping only: it is assigned on paths the transport already runs; nothing here
// starts a timer, sends a request or changes how a request or a stream goes, and every function catches its own
// failure. The panel reads it once a second (readPageDebug), only while it is open.

/** 'failed': no answer (the network). 'aborted': its caller let go. */
export type RequestOutcome = 'done' | 'failed' | 'timeout' | 'aborted';
/** 'timeout': its time ran out. 'error': network, refusal, bad frame. 'page': the page closed it. */
export type StreamEnd = 'timeout' | 'host' | 'error' | 'page';

/** For the median and the longest. */
export const requestSampleCount = 30;

type Ticket = { method: string; route: string; startedAt: number };

const inFlight = new Set<Ticket>();
const totals = { done: 0, failed: 0, timedOut: 0 };
const samples: number[] = [];

const apiSegment = /^[a-z0-9-]{1,32}$/;

/**
 * The part of a request's path the panel may show: `/api/<first segment>` (an id, a file path or a query never), and
 * `other` for anything else.
 */
export function routeOf(path: string): string {
  try {
    const [, api, segment] = new URL(path, 'http://page.invalid').pathname.split('/');
    return api === 'api' && segment !== undefined && apiSegment.test(segment) ? `/api/${segment}` : 'other';
  } catch { return 'other'; }
}

/** An attempt that rejected: its own timeout, its caller's abort, else no answer. */
export function fetchEnd(signal: AbortSignal | null | undefined): RequestOutcome {
  if (!signal?.aborted) return 'failed';
  return (signal.reason as Error | undefined)?.name === 'TimeoutError' ? 'timeout' : 'aborted';
}

/** The ticket ends it (noteRequestEnd). */
export function noteRequestStart(method: string, path: string): Ticket | undefined {
  try {
    const ticket = { method: method.toUpperCase().slice(0, 8), route: routeOf(path), startedAt: Date.now() };
    inFlight.add(ticket);
    return ticket;
  } catch { return undefined; }
}

/** A ticket ends once. */
export function noteRequestEnd(ticket: Ticket | undefined, outcome: RequestOutcome) {
  try {
    if (!ticket || !inFlight.delete(ticket)) return;
    if (outcome === 'done') {
      totals.done++;
      samples.push(Math.max(0, Date.now() - ticket.startedAt));
      if (samples.length > requestSampleCount) samples.shift();
    } else if (outcome === 'failed') totals.failed++;
    else if (outcome === 'timeout') totals.timedOut++;
  } catch { /* the request goes on unrecorded */ }
}

/** `send` with every attempt recorded up to its answer's headers; what it answers or throws is unchanged. */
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

/** As page-stream.ts counts it. `id` is only for the panel's `?stream=`: never shown or copied. */
export type PageStreamDebug = {
  createdAt: number; openedAt: number | null; lastFrameAt: number | null; frames: number; heartbeats: number;
  watches: number; terminals: number; id: string | null; ended: boolean;
};
/** As session/connection/index.ts keeps it. Watch ids are for matching the host's rows only. */
export type WorkstationDebug = {
  streamDown: boolean; reopenAttempt: number; reopenDueAt: number | null; hasStream: boolean;
  watches: { id: string; ready: boolean; readyAt: number | null }[]; terminals: number;
};

// Held weakly: a stream or a Workstation the page dropped is never kept alive here.
let stream: WeakRef<{ debug(): PageStreamDebug }> | undefined;
let workstation: WeakRef<{ debug(): WorkstationDebug | undefined }> | undefined;
let lastEnd: { reason: StreamEnd; at: number } | undefined;
const streamEnds: Record<StreamEnd, number> = { timeout: 0, host: 0, error: 0, page: 0 };
/** Oldest first; `ms` null while one goes on. The causes' own words are not kept. */
export type Outage = { at: number; ms: number | null; sources: string[] };
const outages: Outage[] = [];
const maxOutages = 20;

/** `sources`: the links down. */
export function noteConnection(down: boolean, sources: readonly string[], at = Date.now()) {
  try {
    const open = outages.at(-1)?.ms === null ? outages.at(-1) : undefined;
    if (down && !open) {
      outages.push({ at, ms: null, sources: [...sources] });
      if (outages.length > maxOutages) outages.shift();
    } else if (down && open) {
      for (const source of sources) if (!open.sources.includes(source)) open.sources.push(source);
    } else if (open) open.ms = Math.max(0, at - open.at);
  } catch { /* unrecorded */ }
}

export function notePageStream(current: { debug(): PageStreamDebug }) {
  try { stream = new WeakRef(current); } catch { /* unrecorded */ }
}

export function noteStreamEnd(reason: StreamEnd) {
  try {
    lastEnd = { reason, at: Date.now() };
    streamEnds[reason]++;
  } catch { /* unrecorded */ }
}

export function noteWorkstation(current: { debug(): WorkstationDebug | undefined }) {
  try { workstation = new WeakRef(current); } catch { /* unrecorded */ }
}

// Undefined under Node: the host service's tests import the transport.
type VisibilityDocument = { visibilityState: string; addEventListener(type: 'visibilitychange', listener: () => void): void };
const pageDocument = () => (globalThis as { document?: VisibilityDocument }).document;

const visibility = { trackingSince: null as number | null, lastHiddenAt: null as number | null, hiddenCount: 0 };

function recordVisibility() {
  if (pageDocument()?.visibilityState !== 'hidden') return;
  visibility.lastHiddenAt = Date.now();
  visibility.hiddenCount++;
}

/** Once per page (the panel's first opening). */
export function startVisibilityTracking() {
  const page = pageDocument();
  if (visibility.trackingSince !== null || !page) return;
  visibility.trackingSince = Date.now();
  page.addEventListener('visibilitychange', recordVisibility);
}

export type PageDebug = {
  /** The browser's clock, as every time here. */
  at: number;
  requests: {
    inFlight: { method: string; route: string; startedAt: number }[];
    done: number; failed: number; timedOut: number;
    /** In ms, oldest first. */
    samples: number[];
  };
  stream: PageStreamDebug | null;
  lastEnd: { reason: StreamEnd; at: number } | null;
  streamEnds: Record<StreamEnd, number>;
  outages: Outage[];
  workstation: WorkstationDebug | null;
  visibility: { hidden: boolean; trackingSince: number | null; lastHiddenAt: number | null; hiddenCount: number };
};

function attempt<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

/** A part that cannot be read is empty. */
export function readPageDebug(): PageDebug {
  return {
    at: Date.now(),
    requests: {
      inFlight: [...inFlight].map(({ method, route, startedAt }) => ({ method, route, startedAt })),
      ...totals, samples: [...samples],
    },
    stream: attempt(() => stream?.deref()?.debug() ?? null, null),
    lastEnd: lastEnd ? { ...lastEnd } : null,
    streamEnds: { ...streamEnds },
    outages: outages.map(outage => ({ ...outage, sources: [...outage.sources] })),
    workstation: attempt(() => workstation?.deref()?.debug() ?? null, null),
    visibility: { hidden: pageDocument()?.visibilityState === 'hidden', ...visibility },
  };
}
