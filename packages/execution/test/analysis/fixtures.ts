// fixtures.ts — the analysis face tests' world. One Cell: a data dir, a mapped workspace for project "proj",
// a workflows dir with the develop lane (acceptance required), the analysis face over a fake AIHub (a real
// AihubClient over a fake transport: the tickets, the content CAS, the comments, the memory reads) and a task manager
// running the gate runner. The station's router (E0) carries the face's rows: requests go through registerAnalysis
// and the guard exactly as the socket face hands them over.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { parseHeader, type LaneHeader as Lane } from '@polyforge/workflow';
import { PfError } from '@polyforge/kernel';
import { projectSettings } from '@polyforge/settings';
import {
  Manager, TaskSlots as Slots, TaskStore as Store, type TaskRunner as Runner, type RunOutcome, type RunSpec,
  type TaskRecord as Task,
} from '@polyforge/session/service';
import type { Claims } from '@polyforge/identity';
import type { TaskDefaults as Defaults } from '@polyforge/session/service';
import type { EngineResponse } from '@polyforge/contract/host';
import { DEFAULT_PROFILE, type Identity } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import { AnalysisFace, newTaskManager, registerAnalysis, type AnalysisTasks } from '../../src/analysis/index.ts';
import { registerReview } from '../../src/review/index.ts';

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
  /** its predecessors: listed on the dependencies at any status, as waiting_for on a ready ticket only */
  blockers?: { slug: string; status: string; kind?: string }[];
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
      if (held !== undefined) {
        if (held.requestID === req.request_id && held.machine === machine) {
          return json(200, { kind: 'analysis', key: wi, request_id: req.request_id, status: 'held', expires_at: stamp(held.expiresMs) });
        }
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
    if ((m = /^\/api\/v1\/work-items\/([^/]+)\/dependencies$/.exec(p)) && x.method === 'GET') {
      const edges = this.tickets.get(decodeURIComponent(m[1]!))?.blockers ?? [];
      return json(200, JSON.stringify({ blocking: [], blocked_by: edges.map((e) => ({ wi_id: 'wi_' + e.slug, kind: 'blocks', ...e })) }));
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
        if (this.staleOnce === id) {
          this.staleOnce = '';
          t.content = (t.content ?? '').replace('the body before the write', 'owner edited while the task ran');
          t.updatedAt = this.freshStamp();
          return env(409, 'CORE-409', 'work item changed since it was read (CONTENT_STALE): re-read and write again');
        }
        const req = JSON.parse(body) as {
          content?: string; expected_updated_at?: string; bundle_name?: string;
          transition?: { from: string; to: string; note?: string; approve?: boolean } | null;
        };
        if (req.expected_updated_at && req.expected_updated_at !== t.updatedAt) {
          return env(409, 'CORE-409', 'work item changed since it was read (CONTENT_STALE): re-read and write again');
        }
        if (req.transition !== undefined && req.transition !== null && req.transition.from !== t.status) {
          return json(409, JSON.stringify({ code: 'CORE-409', detail: `${id} is ${t.status}, not ${req.transition.from}`, extra: { reason: 'STATUS_CHANGED' } }));
        }
        if (req.bundle_name !== undefined) t.bundle = req.bundle_name;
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
    ...(t.status === 'ready' && t.blockers !== undefined ? { waiting_for: t.blockers.filter((b) => (b.kind ?? 'blocks') === 'blocks' && b.status !== 'done') } : {}),
  });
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
  runner?: GateRunner;
  execDisabled?: string;
  /** the project's task candidates (default pi:w72/m) */
  candidates?: string[];
  /**
   * the task manager: E8's Manager over the real Store ('real', the default) or the production assembly
   * newTaskManager builds ('production')
   */
  manager?: 'real' | 'production';
  /** the manager's live supervision windows (Config.limits) */
  limits?: Defaults;
}

/** One Cell's analysis face over the fake hub and a task manager (Go w72World / w72RestartWorld). */
export class World {
  readonly root: string;
  /** names the directory of the projects' settings files; no file is written there */
  get configPath() { return join(this.root, 'config.toml'); }
  dataDir!: string;
  ws!: string;
  wf!: string;
  hub!: Hub;
  runner!: GateRunner;
  slots!: Slots;
  face!: AnalysisFace;
  tasks!: AnalysisTasks;
  router!: Router;
  readonly logs: string[] = [];
  shuttingDown = false;
  execDisabled!: string;
  drain: Error | null = null;
  candidates!: string[];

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
    this.slots = new Slots();
    this.slots.setMax(2);
    const client = opts.machine === undefined ? this.hub.client : this.hub.clientFor(opts.machine);
    this.face = new AnalysisFace({
      hub: client,
      dataDir: this.dataDir,
      root: join(this.dataDir, 'runs'),
      slots: this.slots,
      shuttingDown: () => self.shuttingDown,
      execDisabledRefusal: () => (self.execDisabled === '' ? null : new PfError('DAEMON-409', 'execution is disabled on this machine: ' + self.execDisabled)),
      drainRefusal: () => self.drain,
      workspaceFor: (project) => {
        if (project !== 'proj') throw new Error(`no [workspace] maps project ${project}`);
        return self.ws;
      },
      laneOf: (_project, bundle) => laneOf(self.wf, bundle),
      settings: (project) => projectSettings(this.configPath, 'default', project),
      log: (line) => self.logs.push(line),
    });
    const hooks = this.face.taskHooks();
    const resolve = async (project: string): Promise<string[]> => {
      if (self.candidates.length === 0) throw new PfError('', `task spawn refused: no task models for project ${project}`);
      return [...self.candidates];
    };
    const options = {
      store: new Store(this.dataDir),
      runner: this.runner,
      resolve,
      limits: opts.limits === undefined ? null : () => opts.limits!,
    };
    if (opts.manager === 'production') this.tasks = newTaskManager(this.face, options);
    else {
      this.tasks = new Manager({ ...options, ...hooks, slots: this.slots });
      this.face.bindTasks(this.tasks);
    }
    this.router = new Router({ hubs: { resolve: (profile) => ({ profile }) } });
    registerAnalysis(this.router, { face: () => this.face });
    registerReview(this.router, { face: () => this.face });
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

  /** A task token's identity for task id (claims.step = the task id, claims.wi = the work item it serves). */
  taskIdentity(taskID: string, wi = ''): Identity {
    const claims: Claims = { cell: DEFAULT_PROFILE, wi, step: taskID, round: 0, spawnN: 1, kind: 'task' };
    return { kind: 'task', claims };
  }

  stepIdentity(wi: string): Identity {
    const claims: Claims = { cell: DEFAULT_PROFILE, wi, step: 'build', round: 0, spawnN: 1, kind: 'step' };
    return { kind: 'step', claims };
  }

  /** A finished record in the store (Go store.Save in a test). */
  async seed(t: Task): Promise<void> {
    await new Store(this.dataDir).save(t);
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

export function laneOf(wf: string, bundle: string): Lane | null {
  const file = join(wf, bundle, 'LANE.md');
  return existsSync(file) ? parseHeader(readFileSync(file, 'utf8'), bundle) : null;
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
