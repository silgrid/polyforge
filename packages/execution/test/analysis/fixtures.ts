// fixtures.ts — the analysis face tests' world. One Cell: a data dir, a mapped workspace for project "proj",
// a workflows dir with the develop lane (acceptance required), the analysis face over a fake AIHub (a real
// AihubClient over a fake transport: the tickets, the content CAS, the comments, the memory reads) and a task manager
// running the gate runner. The station's router (E0) carries the face's rows: requests go through registerAnalysis
// and the guard exactly as the socket face hands them over.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readdirSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { parseHeader, type LaneHeader as Lane } from '@polyforge/workflow';
import { formatTime } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import {
  ErrClosed,
  ErrLimit,
  ErrNotFound,
  ErrNotRunning,
  ErrorCancelled,
  Manager,
  TaskSlots as Slots,
  TaskStore as Store,
  StuckError,
  type TaskRunner as Runner,
  type RunOutcome,
  type RunSpec,
  type TaskSpawnSpec as SpawnSpec,
  type TaskRecord as Task,
} from '@polyforge/session/service';
import { parseCandidate } from '@polyforge/session/service';
import type { Claims } from '@polyforge/identity';
import type { TaskDefaults as Defaults } from '@polyforge/session/service';
import type { EngineResponse } from '@polyforge/contract/host';
import { DEFAULT_PROFILE, type Identity } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import { AnalysisFace, newTaskManager, registerAnalysis, type AnalysisTasks, type TaskHooks } from '../../src/analysis/index.ts';

export const T = { timeout: 60_000 };

/** Go w72Stamp: the updated_at a fresh fake ticket answers. */
export const w72Stamp = '2026-11-16T00:00:00Z';

/** One fake ticket. */
export interface Ticket {
  id: string;
  slug: string;
  project: string;
  status: string;
  bundle: string | null;
  content: string | null;
  updatedAt: string;
  repoInventory?: string[];
  /** who started it (human, ai, butler); absent = not on the wire */
  source?: string;
  waitingFor?: { slug: string; status: string; via?: string }[];
  /** the status_changed events the fake records for every transition */
  events?: { type: string; payload: unknown }[];
  attrs?: Record<string, unknown>;
  /** the title (absent = 'the goal') */
  goal?: string;
  /** when it finished (absent = not finished) */
  closedAt?: string;
}

/** One exchange the fake AIHub saw. */
export interface HubCall {
  method: string;
  path: string;
  body: string;
}

/** A failure the fake AIHub answers for a ticket read: an envelope, or a transport throw. */
export type HubFail = { status: number; code: string; detail: string } | { transport: string };

/** One analysis round the fake AIHub holds (its `analysis` lease). */
export interface FakeRound {
  requestID: string;
  machine: string;
  token: string;
  expiresMs: number;
}

/** The analysis kind's lease time on the fake AIHub (the server's 300 s). */
export const roundTTLms = 300_000;

/**
 * The fake AIHub (Go w72Hub over fakeHub): tickets with content and the content CAS, comments, memory reads, and the
 * analysis kind of the lease base (one holder per ticket, refused at once naming it, the PATCH lease_fence) — the
 * semantics internal/aihub/core/lease.go pins, on a clock the test may move.
 */
export class Hub {
  readonly tickets = new Map<string, Ticket>();
  readonly comments = new Map<string, string[]>();
  readonly reads = new Map<string, number>();
  readonly fail = new Map<string, HubFail>();
  readonly calls: HubCall[] = [];
  /** the run summaries GET /api/v1/run-summaries pages through, newest first; null = an AIHub without the route */
  runSummaries: Array<Record<string, any>> | null = [];
  /** Go staleOnce: the FIRST content PATCH of this id answers CONTENT_STALE and injects an owner edit elsewhere */
  staleOnce = '';
  /** staleOnce's injected edit for this id; absent = the owner edit elsewhere */
  readonly staleEdits = new Map<string, (t: Ticket) => void>();
  /** every content PATCH of these ids answers a conflict without changing the ticket (pf233ConflictHub) */
  readonly conflictAlways = new Set<string>();
  /** a ticket read of this id waits for the promise (pf233SlowHub) */
  readonly gate = new Map<string, Promise<void>>();
  /** project → its repos (GET /api/v1/projects/{p}) */
  readonly projectRepos = new Map<string, string[]>();
  /** the memory search answer */
  memAnswer = '{"items":[]}';
  /** the dependency edges written (POST /work-items/{id}/dependencies) */
  readonly deps: Array<{ blocking: string; blocked: string; kind: string }> = [];
  /** a dependency write naming one of these blockers is refused CORE-404 */
  readonly refuseBlockers = new Set<string>();
  /** the page size the work-item list answers (the client asks for more: the pages still follow) */
  listPageSize = 2;
  /** ticket id → its analysis round */
  readonly rounds = new Map<string, FakeRound>();
  /** the round clock (ms); null = the wall clock */
  clockMs: number | null = null;
  /** an older AIHub: every round registration answers AUTH-403 with this reason ("" = rounds served) */
  refuseRounds = '';
  /** every lease call answers this much later (an AIHub round trip; 0 = at once) */
  leaseDelayMs = 0;
  /** the round registrations a machine was refused, in order */
  readonly roundRefusals: Array<{ machine: string; wi: string }> = [];
  #stampN = 0;
  readonly client: AihubClient;

  constructor(machine = 'm_test') {
    this.client = this.clientFor(machine);
  }

  /** One more station's client on this AIHub: its own machine identity, the same tickets and rounds. */
  clientFor(machine: string): AihubClient {
    const c = new AihubClient('http://aihub.test', 'hub-key', {
      transport: { send: (x: HubExchange) => this.#send(x) },
    });
    c.setMachineIdentity(machine, generateKeyPairSync('ed25519').privateKey);
    return c;
  }

  nowMs(): number {
    return this.clockMs ?? Date.now();
  }

  /** wi's live round (an expired one is gone, as the server's >= boundary says). */
  roundOf(wi: string): FakeRound | undefined {
    const r = this.rounds.get(wi);
    if (r !== undefined && r.expiresMs <= this.nowMs()) {
      this.rounds.delete(wi);
      return undefined;
    }
    return r;
  }

  #lease(verb: string, machine: string, body: string): HubAnswer {
    const json = (status: number, v: unknown): HubAnswer => ({ status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(JSON.stringify(v)) });
    const refuse = (status: number, code: string, reason: string, detail: string, more: Record<string, string> = {}) =>
      json(status, { code, detail, extra: { reason, ...more } });
    const req = JSON.parse(body) as { request_id: string; work_item: string; token?: string };
    const wi = req.work_item;
    const stamp = (ms: number) => new Date(ms).toISOString();
    const held = this.roundOf(wi);
    if (verb === 'acquire') {
      if (this.refuseRounds !== '') return refuse(403, 'AUTH-403', this.refuseRounds, 'machine ' + machine + ' does not hold the current session of ' + wi);
      if (held !== undefined) {
        if (held.requestID === req.request_id && held.machine === machine) {
          return json(200, { kind: 'analysis', key: wi, request_id: req.request_id, status: 'held', expires_at: stamp(held.expiresMs) });
        }
        this.roundRefusals.push({ machine, wi });
        return refuse(409, 'CORE-409', 'LEASE_HELD', `lease analysis of ${wi} is held by machine ${held.machine}`, {
          machine_id: held.machine,
          request_id: held.requestID,
          expires_at: stamp(held.expiresMs),
        });
      }
      const r: FakeRound = { requestID: req.request_id, machine, token: randomBytes(32).toString('hex'), expiresMs: this.nowMs() + roundTTLms };
      this.rounds.set(wi, r);
      return json(200, { kind: 'analysis', key: wi, request_id: r.requestID, status: 'granted', token: r.token, expires_at: stamp(r.expiresMs) });
    }
    if (verb === 'renew') {
      if (held === undefined || held.requestID !== req.request_id || held.token !== req.token) {
        return refuse(409, 'CORE-409', 'LEASE_LOST', `lease analysis/${wi} is not held`);
      }
      held.expiresMs = this.nowMs() + roundTTLms;
      return json(200, { kind: 'analysis', key: wi, request_id: held.requestID, status: 'granted', expires_at: stamp(held.expiresMs) });
    }
    // release
    if (held !== undefined) {
      const mine = held.requestID === req.request_id && held.machine === machine;
      if ((req.token ?? '') !== '' ? held.token !== req.token : !mine) {
        return refuse(403, 'AUTH-403', (req.token ?? '') !== '' ? 'LEASE_TOKEN_MISMATCH' : 'LEASE_TOKEN_REQUIRED', 'not the holder');
      }
      this.rounds.delete(wi);
    }
    return json(200, { kind: 'analysis', key: wi, request_id: req.request_id, status: 'released' });
  }

  /** Go w72Ticket: one ready execution ticket on the develop lane with the given body. */
  ticket(id: string, body: string, over: Partial<Ticket> = {}): Ticket {
    const t: Ticket = { id, slug: id, project: 'proj', status: 'ready', bundle: 'develop', content: body, updatedAt: w72Stamp, ...over };
    this.tickets.set(id, t);
    return t;
  }

  content(id: string): string {
    return this.tickets.get(id)?.content ?? '';
  }

  commentsOf(id: string): string[] {
    return [...(this.comments.get(id) ?? [])];
  }

  readsOf(id: string): number {
    return this.reads.get(id) ?? 0;
  }

  /** A stamp no previous read has seen (Go w72FreshStamp). */
  freshStamp(): string {
    this.#stampN++;
    return `2026-11-17T00:00:${String(this.#stampN % 60).padStart(2, '0')}.${String(this.#stampN).padStart(6, '0')}Z`;
  }

  async #send(x: HubExchange): Promise<HubAnswer> {
    const path = Buffer.from(x.requestURI, 'latin1').toString('utf8');
    const body = x.body?.toString('utf8') ?? '';
    this.calls.push({ method: x.method, path, body });
    const json = (status: number, text: string): HubAnswer => ({ status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(text) });
    const env = (status: number, code: string, detail: string) => json(status, JSON.stringify({ code, detail }));
    const [p, query] = path.split('?') as [string, string | undefined];
    let m: RegExpMatchArray | null;
    if ((m = /^\/api\/v1\/leases\/analysis\/(acquire|renew|release)$/.exec(p)) && x.method === 'POST') {
      let machine = '';
      for (let i = 0; i < x.headers.length; i += 2) if (x.headers[i]!.toLowerCase() === 'x-pf-machine-id') machine = x.headers[i + 1]!;
      if (this.leaseDelayMs > 0) await new Promise((r) => setTimeout(r, this.leaseDelayMs));
      return this.#lease(m[1]!, machine, body);
    }
    if ((m = /^\/api\/v1\/work-items\/([^/]+)\/analysis-facts$/.exec(p)) && x.method === 'PUT') {
      // the AIHub's rule: only the machine holding the ticket's live analysis round writes its facts
      const id = decodeURIComponent(m[1]!);
      let machine = '';
      for (let i = 0; i < x.headers.length; i += 2) if (x.headers[i]!.toLowerCase() === 'x-pf-machine-id') machine = x.headers[i + 1]!;
      const t = this.tickets.get(id);
      if (t === undefined) return env(404, 'CORE-404', 'work item not found');
      const r = this.roundOf(id);
      if (r === undefined || r.machine !== machine) {
        return json(409, JSON.stringify({ code: 'CORE-409', detail: `machine ${machine} does not hold the analysis lease of ${id}`, extra: { reason: 'ANALYSIS_LEASE_NOT_HELD' } }));
      }
      const req = JSON.parse(body) as { components: string[]; foundational: boolean };
      t.attrs = { ...(t.attrs ?? {}), components: [...req.components].sort(), foundational: req.foundational };
      return json(200, ticketJSON(t));
    }
    if (p === '/api/v1/run-summaries' && x.method === 'GET') {
      if (this.runSummaries === null) return { status: 404, headers: { 'content-type': ['text/plain; charset=utf-8'] }, body: Buffer.from('404 page not found\n') };
      const q = new URLSearchParams(query ?? '');
      const ended = (s: Record<string, any>) => s.capsule.session_ended_at as string;
      const rows = this.runSummaries
        .filter((s) => s.lane.name === q.get('lane') && (!q.has('project') || s.work_item.project === q.get('project')))
        .filter((s) => ended(s) >= (q.get('since') ?? '') && ended(s) <= (q.get('until') ?? '9'))
        .sort((a, b) => (ended(a) < ended(b) ? 1 : ended(a) > ended(b) ? -1 : 0));
      const from = Number(q.get('after') ?? '0');
      const limit = Number(q.get('limit') ?? '200');
      const page = rows.slice(from, from + limit);
      const next = from + limit < rows.length ? String(from + limit) : '';
      return json(200, JSON.stringify({ items: page.map((s) => ({ work_item_id: s.work_item.id, slug: s.work_item.slug, project: s.work_item.project,
        capsule_id: s.capsule.id, written_at: s.written_at, summary: s })), next_cursor: next }));
    }
    if (p === '/api/v1/work-items' && x.method === 'GET') {
      // newest first, as the AIHub; the cursor is the offset
      const q = new URLSearchParams(query ?? '');
      const rows = [...this.tickets.values()].filter((t) => !q.has('project') || t.project === q.get('project')).reverse();
      const from = Number(q.get('after') ?? '0');
      const page = rows.slice(from, from + this.listPageSize);
      const next = from + this.listPageSize < rows.length ? String(from + this.listPageSize) : '';
      return json(200, `{"items":[${page.map(ticketJSON).join(',')}],"total":${page.length},"next_cursor":${JSON.stringify(next)}}`);
    }
    if ((m = /^\/api\/v1\/work-items\/([^/]+)\/dependencies$/.exec(p)) && x.method === 'POST') {
      const blocked = decodeURIComponent(m[1]!);
      const req = JSON.parse(body) as { blocking_wi_id: string; kind: string };
      if (this.refuseBlockers.has(req.blocking_wi_id)) return env(404, 'CORE-404', 'work item ' + req.blocking_wi_id);
      if (!this.deps.some((d) => d.blocking === req.blocking_wi_id && d.blocked === blocked && d.kind === req.kind)) {
        this.deps.push({ blocking: req.blocking_wi_id, blocked, kind: req.kind });
      }
      return json(200, '{}');
    }
    if ((m = /^\/api\/v1\/work-items\/([^/]+)\/comments$/.exec(p)) && x.method === 'POST') {
      const id = decodeURIComponent(m[1]!);
      const req = JSON.parse(body) as { body?: string };
      if (!req.body || req.body.trim() === '') return env(400, 'CORE-400', 'comment body required');
      this.comments.set(id, [...(this.comments.get(id) ?? []), req.body]);
      return json(201, '{}');
    }
    if ((m = /^\/api\/v1\/work-items\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (x.method === 'GET') {
        this.reads.set(id, this.readsOf(id) + 1);
        const g = this.gate.get(id);
        if (g !== undefined) await g;
        const f = this.fail.get(id);
        if (f !== undefined) {
          if ('transport' in f) throw new Error(f.transport);
          return env(f.status, f.code, f.detail);
        }
        const t = this.tickets.get(id);
        if (t === undefined) return env(404, 'CORE-404', 'work item not found');
        if ((query ?? '').includes('include=events')) return json(200, JSON.stringify({ ...JSON.parse(ticketJSON(t)), attrs: { events: t.events ?? [] } }));
        return json(200, ticketJSON(t));
      }
      if (x.method === 'PATCH') {
        const t = this.tickets.get(id);
        if (t === undefined) return env(404, 'CORE-404', 'work item not found');
        if (this.conflictAlways.has(id)) return env(409, 'CORE-409', 'the ticket changed since it was read');
        if (this.staleOnce === id) {
          this.staleOnce = '';
          const edit = this.staleEdits.get(id);
          if (edit !== undefined) edit(t);
          else t.content = (t.content ?? '').replace('the body before the write', 'owner edited while the task ran');
          t.updatedAt = this.freshStamp();
          return env(409, 'CORE-409', 'work item changed since it was read (CONTENT_STALE): re-read and write again');
        }
        const req = JSON.parse(body) as {
          content?: string; expected_updated_at?: string; lease_fence?: { kind: string; request_id: string; token: string } | null;
          transition?: { from: string; to: string; note?: string; approve?: boolean } | null;
        };
        if (req.lease_fence !== undefined && req.lease_fence !== null) {
          const r = this.roundOf(id);
          if (r === undefined || r.requestID !== req.lease_fence.request_id || r.token !== req.lease_fence.token) {
            return json(409, JSON.stringify({ code: 'CORE-409', detail: 'the analysis lease no longer holds ' + id, extra: { reason: 'LEASE_LOST' } }));
          }
        }
        if (req.expected_updated_at && req.expected_updated_at !== t.updatedAt) {
          return env(409, 'CORE-409', 'work item changed since it was read (CONTENT_STALE): re-read and write again');
        }
        if (req.transition !== undefined && req.transition !== null && req.transition.from !== t.status) {
          return json(409, JSON.stringify({ code: 'CORE-409', detail: `${id} is ${t.status}, not ${req.transition.from}`, extra: { reason: 'STATUS_CHANGED' } }));
        }
        if (req.content !== undefined) {
          t.content = req.content;
          t.updatedAt = this.freshStamp();
        }
        if (req.transition !== undefined && req.transition !== null) {
          (t.events ??= []).push({ type: 'status_changed', payload: { from: t.status, to: req.transition.to, note: req.transition.note ?? '', ...(req.transition.approve === true ? { approved: true } : {}) } });
          t.status = req.transition.to;
          t.updatedAt = this.freshStamp();
        }
        return json(200, ticketJSON(t));
      }
    }
    if ((m = /^\/api\/v1\/projects\/([^/]+)$/.exec(p))) {
      const name = decodeURIComponent(m[1]!);
      return json(200, JSON.stringify({ id: 'prj_' + name, name, repos: (this.projectRepos.get(name) ?? []).map((n) => ({ name: n })) }));
    }
    if (p === '/api/v1/memories/search') {
      void query;
      return json(200, this.memAnswer);
    }
    if ((m = /^\/api\/v1\/memories\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (query === 'format=content') return { status: 200, headers: { 'content-type': ['text/plain'] }, body: Buffer.from('content of ' + id) };
      return json(200, JSON.stringify({ id, project_id: id.startsWith('mem_other') ? 'prj_other' : 'prj_proj', type: 'fact.x' }));
    }
    return env(404, 'CORE-404', 'no route ' + x.method + ' ' + p);
  }
}

function ticketJSON(t: Ticket): string {
  return JSON.stringify({
    id: t.id,
    slug: t.slug,
    seq: 1,
    project_id: 'prj_' + t.project,
    project: t.project,
    goal: t.goal ?? 'the goal',
    content: t.content,
    parent_id: null,
    status: t.status,
    priority: 'normal',
    milestone: null,
    labels: null,
    attrs: t.attrs ?? null,
    reporter: 'usr_1',
    assignee: null,
    waiting_on: null,
    bundle_name: t.bundle,
    created_at: '2026-11-16T00:00:00Z',
    updated_at: t.updatedAt,
    closed_at: t.closedAt ?? null,
    repo_inventory: t.repoInventory?.map((n) => ({ name: n })),
    ...(t.source !== undefined ? { source: t.source } : {}),
    ...(t.waitingFor !== undefined ? { waiting_for: t.waitingFor } : {}),
  });
}

/** One persisted queue entry as a test reads it. */
export interface QueueEntryView {
  work_item_id: string;
  redo_request_id?: string;
  retries: number;
  enqueued_at: string;
}

/** Go readW72Queue / pf233QueueEntriesFrom: the queue file's entries under dataDir ([] when there is none). */
export function readQueue(dataDir: string): QueueEntryView[] {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, 'analysis-queue.json'), 'utf8');
  } catch {
    return [];
  }
  return (JSON.parse(raw) as { entries: QueueEntryView[] | null }).entries ?? [];
}

export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, {recursive: true});
  const text = `---\nformat: 1\nlane: ${name}\nsummary: test lane ${name}\n${front}---\n`;
  writeFileSync(join(dir, 'LANE.md'), text);
  for (const step of parseHeader(text).steps) if (step.brief) writeFileSync(join(dir, step.brief), 'fixture');
  return dir;
}


/** Go w72Runner: every run waits on one gate (or the run's signal); records the task ids in run order. */
export class GateRunner implements Runner {
  readonly calls: string[] = [];
  readonly specs: RunSpec[] = [];
  fail = false;
  capped = false;
  #open!: () => void;
  #gate: Promise<void>;
  /** a custom run (w72StuckRunner); undefined = the gate run */
  custom: ((signal: AbortSignal, spec: RunSpec, n: number) => Promise<RunOutcome>) | undefined;

  constructor() {
    this.#gate = new Promise((r) => (this.#open = r));
  }

  release(): void {
    this.#open();
  }

  specOf(id: string): RunSpec | undefined {
    return this.specs.find((s) => s.taskID === id);
  }

  async run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome> {
    this.calls.push(spec.taskID);
    this.specs.push(spec);
    if (this.custom !== undefined) return this.custom(signal, spec, this.specs.length);
    const aborted = new Promise<'abort'>((r) => {
      if (signal.aborted) r('abort');
      signal.addEventListener('abort', () => r('abort'), { once: true });
    });
    if ((await Promise.race([this.#gate.then(() => 'open' as const), aborted])) === 'abort') {
      return { result: { report: '', tokens: 0, tokenCapped: false }, err: signal.reason instanceof Error ? signal.reason : new Error('aborted') };
    }
    if (this.fail) return { result: { report: '', tokens: 0, tokenCapped: false }, err: new Error('the model exploded') };
    if (this.capped) return { result: { report: 'half a draft', tokens: 5, tokenCapped: true }, err: null };
    progress?.(5);
    return { result: { report: 'draft of ' + spec.taskID, tokens: 5, tokenCapped: false }, err: null };
  }
}

/** The task bound the fake manager shares with the face (E8 Slots' surface). */
export class FakeSlots {
  #max = 2;
  #running = 0;
  setMax(n: number): void {
    this.#max = n <= 0 ? 2 : n;
  }
  max(): number {
    return this.#max;
  }
  running(): number {
    return this.#running;
  }
  acquire(): boolean {
    if (this.#running >= this.#max) return false;
    this.#running++;
    return true;
  }
  release(): void {
    this.#running--;
  }
}

/** What a manager the world builds gets: the face's hooks, the bound, the runner, the clock. */
export interface ManagerParts {
  hooks: TaskHooks & { onTerminal?: (t: Task) => void | Promise<void>; promptFor?: (t: Task) => Promise<string> };
  slots: FakeSlots;
  runner: Runner;
  dataDir: string;
  /** the project's task candidates (Go TaskModels) */
  candidates: (project: string) => string[];
  /** called at the admission point (the slot taken, before the record exists) with the spec's analysis_of */
  onAdmitted?: (wi: string) => void;
  /** awaited after the record exists and its run started, before spawn answers (a race seam) */
  afterCreate?: (t: Task) => Promise<void>;
}

let idN = 0;
function testTaskID(): string {
  idN++;
  return 'task_' + (Date.now() % 0xffffffff).toString(16).padStart(8, '0') + idN.toString(16).padStart(8, '0');
}

/**
 * A stand-in of E8's Manager with the same F21 semantics (spawn → admit, the bound, a running record, the candidates in
 * order, one terminal state, then release → done → onTerminal; close() the linearization point), kept for the two
 * race-seam tests only: afterCreate holds a spawn's answer back while the test interleaves a shutdown or a request.
 * Every other test runs on E8's Manager over the real task-reports Store (DEFAULT_MANAGER).
 */
export class FakeManager implements AnalysisTasks {
  readonly #p: ManagerParts;
  readonly #live = new Map<string, { t: Task; ac: AbortController; user: boolean }>();
  readonly #store = new Map<string, Task>();
  readonly #runs = new Set<Promise<void>>();
  #closed = false;
  /** every spawn the manager admitted, in order (the W72 audit) */
  readonly admitted: Array<{ id: string; wi: string; afterClose: boolean }> = [];

  constructor(p: ManagerParts) {
    this.#p = p;
  }

  async spawn(spec: SpawnSpec): Promise<Task> {
    if (this.#closed) throw new ErrClosed();
    const cands = this.#p.candidates(spec.project);
    if (cands.length === 0) throw new Error(`task spawn refused: no task models for project ${spec.project}: set host.default_models in config.toml`);
    const dir = await this.#p.hooks.workDir(spec.project);
    if (this.#closed) throw new ErrClosed();
    await this.#p.hooks.admit();
    if (this.#closed) {
      this.#p.hooks.done();
      throw new ErrClosed();
    }
    if (!this.#p.slots.acquire()) {
      this.#p.hooks.done();
      throw new ErrLimit(this.#p.slots.running(), this.#p.slots.max());
    }
    this.#p.onAdmitted?.(spec.analysis_of ?? '');
    const now = formatTime(new Date());
    const t: Task = {
      id: testTaskID(),
      spec: { ...spec, candidates: cands, max_duration_ns: 40 * 60e9, max_tokens: 1_000_000 },
      state: 'running',
      created_at: now,
      started_at: now,
      wall_consumed_ns: 0,
      tokens_consumed: 0,
    };
    const e = { t, ac: new AbortController(), user: false };
    this.#live.set(t.id, e);
    this.admitted.push({ id: t.id, wi: spec.analysis_of ?? '', afterClose: this.#closed });
    const run = this.#run(e, dir);
    this.#runs.add(run);
    void run.finally(() => this.#runs.delete(run));
    await this.#p.afterCreate?.(structuredClone(t));
    return structuredClone(t);
  }

  async #run(e: { t: Task; ac: AbortController; user: boolean }, dir: string): Promise<void> {
    await Promise.resolve();
    const t = e.t;
    let report = '';
    let completed = false;
    let capped = false;
    let lastErr: Error | null = null;
    const attempts: NonNullable<Task['attempts']> = [];
    const cands = t.spec.candidates ?? [];
    for (let i = 0; i < cands.length; i++) {
      if (e.ac.signal.aborted) break;
      const pf = (await this.#p.hooks.promptFor?.(structuredClone(t))) ?? '';
      const out = await this.#p.runner.run(e.ac.signal, {
        candidate: parseCandidate(cands[i]!),
        prompt: pf !== '' ? pf : (t.spec.prompt ?? ''),
        maxTokens: t.spec.max_tokens,
        workDir: dir,
        taskID: t.id,
        workItem: t.spec.analysis_of ?? '',
        attempt: i + 1,
        scratchTaskDir: '',
        scratchRawDir: '',
        limits: {} as RunSpec['limits'],
      });
      report = out.result.report;
      if (out.err instanceof StuckError) {
        attempts.push({ candidate: cands[i], cause: out.err.stuckCause, evidence: out.err.evidence });
        continue;
      }
      if (out.err !== null) {
        lastErr = out.err;
        break;
      }
      if (out.result.tokenCapped) capped = true;
      else completed = true;
      break;
    }
    const final: Task = { ...t, report, ended_at: formatTime(new Date()) };
    if (attempts.length > 0) final.attempts = attempts;
    if (completed) final.state = 'completed';
    else if (e.user) {
      final.state = 'interrupted';
      final.error = ErrorCancelled;
    } else if (capped) {
      final.state = 'capped';
      final.truncated = true;
    } else if (e.ac.signal.aborted) {
      final.state = 'interrupted';
      final.error = 'the daemon stopped while the task ran';
    } else {
      final.state = 'failed';
      final.error = lastErr?.message ?? 'no model candidate could complete the task';
    }
    this.#store.set(final.id, final);
    this.#p.slots.release();
    this.#p.hooks.done();
    this.#live.delete(final.id);
    await this.#p.hooks.onTerminal?.(structuredClone(final));
  }

  /** a finished record in the store (Go store.Save in a test) */
  async seed(t: Task): Promise<void> {
    this.#store.set(t.id, structuredClone(t));
  }

  async list(): Promise<Task[]> {
    const all = new Map<string, Task>(this.#store);
    for (const [id, e] of this.#live) all.set(id, e.t);
    return [...all.values()].map((t) => structuredClone(t)).reverse();
  }

  async show(id: string): Promise<Task> {
    const t = this.#live.get(id)?.t ?? this.#store.get(id);
    if (t === undefined) throw new ErrNotFound();
    return structuredClone(t);
  }

  async cancel(id: string): Promise<void> {
    const e = this.#live.get(id);
    if (e === undefined) {
      if (this.#store.has(id)) throw new ErrNotRunning();
      throw new ErrNotFound();
    }
    e.user = true;
    e.ac.abort(new Error(ErrorCancelled));
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const e of this.#live.values()) e.ac.abort(new Error('the station stopped'));
    while (this.#runs.size > 0) await Promise.allSettled([...this.#runs]);
  }
}

/** World options. */
export interface WorldOptions {
  /** the data dir (a restart world shares one) */
  dataDir?: string;
  /** the workspace of project proj (shared across a restart) */
  ws?: string;
  /** the workflows dir (shared across a restart) */
  wf?: string;
  hub?: Hub;
  /** this station's machine on the hub (default: the hub's own client, m_test) */
  machine?: string;
  /** the analysis rounds' renewal period (default: an hour — tests tick by hand) */
  roundRenewEveryMs?: number;
  runner?: GateRunner;
  drainIntervalMs?: number;
  execDisabled?: string;
  /** the project's task candidates (default pi:w72/m) */
  candidates?: string[];
  /**
   * the task manager: E8's Manager over the real Store with the admission probe ('real'), the production assembly
   * newTaskManager builds ('production'), or the stand-in (a race seam, 'fake')
   */
  manager?: 'real' | 'production' | 'fake';
  /** the manager's live supervision windows (Config.limits) */
  limits?: Defaults;
}

/** The manager a World builds unless it names one (E7_MANAGER=fake|real overrides). */
export const DEFAULT_MANAGER: 'real' | 'production' | 'fake' = (process.env.E7_MANAGER as 'real' | 'production' | 'fake' | undefined) ?? 'real';

/** One Cell's analysis face over the fake hub and a task manager (Go w72World / w72RestartWorld). */
export class World {
  readonly root: string;
  dataDir!: string;
  ws!: string;
  wf!: string;
  hub!: Hub;
  runner!: GateRunner;
  slots!: FakeSlots | Slots;
  face!: AnalysisFace;
  tasks!: AnalysisTasks;
  /** the stand-in manager (null with E8's) */
  fake!: FakeManager | null;
  router!: Router;
  readonly logs: string[] = [];
  shuttingDown = false;
  execDisabled!: string;
  drain: Error | null = null;
  readonly jobs = new Set<string>();
  candidates!: string[];
  /** the manager's admission probe (W72) */
  onAdmitted: ((wi: string) => void) | null = null;
  /** the manager's race seam: awaited between a spawn's record and its answer */
  afterCreate: ((t: Task) => Promise<void>) | null = null;

  constructor(opts: WorldOptions = {}) {
    this.root = mkdtempSync(join(tmpdir(), 'pf-e7-'));
    try {
      this.#build(opts);
    } catch (err) {
      rmSync(this.root, { recursive: true, force: true });
      throw err;
    }
  }

  #build(opts: WorldOptions): void {
    this.dataDir = opts.dataDir ?? join(this.root, 'data');
    this.ws = opts.ws ?? join(this.root, 'ws');
    this.wf = opts.wf ?? join(this.root, 'wf');
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.ws, { recursive: true });
    if (opts.wf === undefined) writeLane(this.wf, 'develop', 'steps:\n  - { id: build, run: session, brief: work.md }\n');
    this.hub = opts.hub ?? new Hub();
    this.runner = opts.runner ?? new GateRunner();
    this.execDisabled = opts.execDisabled ?? '';
    this.candidates = opts.candidates ?? ['pi:w72/m'];
    const self = this;
    const kind = opts.manager ?? DEFAULT_MANAGER;
    if (kind !== 'fake') {
      const slots = new Slots();
      slots.setMax(2);
      this.slots = slots;
    } else {
      this.slots = new FakeSlots();
    }
    const client = opts.machine === undefined ? this.hub.client : this.hub.clientFor(opts.machine);
    this.face = new AnalysisFace({
      hub: client,
      roundHub: client,
      roundRenewEveryMs: opts.roundRenewEveryMs ?? 3_600_000,
      dataDir: this.dataDir,
      root: join(this.dataDir, 'runs'),
      drainIntervalMs: opts.drainIntervalMs ?? 50,
      slots: this.slots as unknown as Slots,
      shuttingDown: () => self.shuttingDown,
      execDisabledRefusal: () => (self.execDisabled === '' ? null : new PfError('DAEMON-409', 'execution is disabled on this machine: ' + self.execDisabled)),
      drainRefusal: () => self.drain,
      workspaceFor: (project) => {
        if (project !== 'proj') throw new Error(`no [workspace] maps project ${project}`);
        return self.ws;
      },
      laneOf: (project, bundle) => laneOf(self.wf, project === 'proj' ? self.ws : '', bundle),
      lanesOf: (project) => lanesOf(self.wf, project === 'proj' ? self.ws : ''),
      claimRepoNames: async (wi, project) => {
        const t = self.hub.tickets.get(wi);
        if (t?.repoInventory !== undefined && t.repoInventory.length > 0) return [...t.repoInventory];
        return self.hub.projectRepos.get(project) ?? [];
      },
      jobHeld: (wi) => self.jobs.has(wi),
      log: (line) => self.logs.push(line),
    });
    const hooks = this.face.taskHooks();
    const resolve = async (project: string): Promise<string[]> => {
      if (self.candidates.length === 0) throw new PfError('', `task spawn refused: no task models for project ${project}`);
      return [...self.candidates];
    };
    if (kind === 'production') {
      this.fake = null;
      this.tasks = newTaskManager(this.face, {
        store: new Store(this.dataDir),
        runner: this.runner,
        resolve,
        limits: opts.limits === undefined ? null : () => opts.limits!,
      });
    } else if (kind === 'real') {
      this.fake = null;
      this.tasks = new Manager({
        store: new Store(this.dataDir),
        runner: this.runner,
        resolve,
        ...hooks,
        // the admission point, observed (W72)
        admit: async () => {
          await hooks.admit();
          self.onAdmitted?.('');
        },
        slots: this.slots as Slots,
        limits: opts.limits === undefined ? null : () => opts.limits!,
      });
    } else {
      this.fake = new FakeManager({ hooks, slots: this.slots as FakeSlots, runner: this.runner, dataDir: this.dataDir, candidates: () => self.candidates, onAdmitted: (wi) => self.onAdmitted?.(wi), afterCreate: async (t) => self.afterCreate?.(t) });
      this.tasks = this.fake;
    }
    if (kind !== 'production') this.face.bindTasks(this.tasks);
    this.router = new Router({ hubs: { resolve: (profile) => ({ profile }) } });
    registerAnalysis(this.router, { face: () => this.face });
  }

  /** the face's first load (Go New's analysisQ.load) */
  async start(): Promise<this> {
    await this.face.load();
    return this;
  }

  /** One request through the router as the identity (default: the user face). */
  async req(method: string, path: string, body = '', identity: Identity = { kind: 'user', profile: '' }): Promise<{ code: number; body: string; json: any }> {
    const res: EngineResponse = await this.router.dispatch({ method, path, body: body === '' ? null : Buffer.from(body) }, identity);
    const text = Buffer.from(res.body).toString('utf8');
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { code: res.status, body: text, json };
  }

  /** Go w72Enqueue. */
  async enqueue(wi: string): Promise<{ state: string; task_id?: string; detail?: string }> {
    const r = await this.req('POST', '/analysis/enqueue', JSON.stringify({ work_item_id: wi, project: 'proj' }));
    if (r.code !== 200) throw new Error(`enqueue ${wi} = ${r.code} ${r.body}`);
    return r.json;
  }

  /** Go readW72Queue: the persisted queue file's work item ids (null file = none). */
  queueIDs(): string[] {
    return this.queueEntries().map((e) => e.work_item_id);
  }

  queueEntries(): QueueEntryView[] {
    return readQueue(this.dataDir);
  }

  /** A task token's identity for task id (claims.step = the task id, claims.wi = the work item it serves). */
  taskIdentity(taskID: string, wi = ''): Identity {
    const claims: Claims = { cell: DEFAULT_PROFILE, wi, step: taskID, round: 0, spawnN: 1, kind: 'task' };
    return { kind: 'task', claims };
  }

  stepIdentity(wi: string): Identity {
    const claims: Claims = { cell: DEFAULT_PROFILE, wi, step: 'build', round: 0, spawnN: 1, kind: 'step' };
    return { kind: 'step', claims };
  }

  /** Go w72ProbeWrite: one draft write as the task (its token). */
  async probeWrite(taskID: string, content: string, wi?: string): Promise<{ code: number; body: string }> {
    const tk = await this.tasks.show(taskID).catch(() => null);
    return this.req('POST', '/task/analysis-write', JSON.stringify({ content }), this.taskIdentity(taskID, wi ?? tk?.spec.analysis_of ?? ''));
  }

  /** A finished record in the store (Go store.Save in a test). */
  async seed(t: Task): Promise<void> {
    if (this.fake !== null) await this.fake.seed(t);
    else await new Store(this.dataDir).save(t);
  }

  /** Go w72FillSlots: n running filler tasks (POST /task/spawn is cut: the manager is called directly). */
  async fill(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await this.tasks.spawn({ project: 'proj', prompt: 'filler' });
  }

  /** Go w72AnalysisTask: one scheduled analysis, running (its runner call started). */
  async analysisTask(wi: string, body = '## 背景\n\nthe body before the write\n\n## Acceptance\n\n- AC1 x — carried by build\n'): Promise<string> {
    this.hub.ticket(wi, body);
    const res = await this.enqueue(wi);
    if (res.state !== 'scheduled') throw new Error(`the analysis must schedule at once: ${JSON.stringify(res)}`);
    await waitFor('the analysis task running', () => this.runner.calls.includes(res.task_id!));
    return res.task_id!;
  }

  /** The tasks bound to wi (analysis_of). */
  async tasksOf(wi: string): Promise<Task[]> {
    return (await this.tasks.list()).filter((t) => t.spec.analysis_of === wi);
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    await this.face.close();
  }

  /** stop and remove the world's own directories */
  async dispose(): Promise<void> {
    await this.close();
    this.runner.release();
    rmSync(this.root, { recursive: true, force: true });
  }
}

function lanesOf(wf: string, ws: string) {
  const lanes = new Map<string, Lane>();
  for (const root of [wf, join(ws,'.polyforge','workflows')]) {
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const file = join(root, name, 'LANE.md');
      if (existsSync(file)) lanes.set(name, parseHeader(readFileSync(file, 'utf8'), name));
    }
  }
  return [...lanes.values()];
}
export function laneOf(wf: string, ws: string, bundle: string) {
  return lanesOf(wf, ws).find(l => l.lane === bundle) ?? null;
}

/** Polls cond until it holds (bounded, Go waitFor/w72WaitFor). */
export async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for: ' + what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
