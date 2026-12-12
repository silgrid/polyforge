// fixtures.ts — the step face tests' world (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepcall_test.go
// c4Fixture): a live work item whose capsule carries a develop-shaped lane snapshot (c4Lane), an execution record
// (build's round started at the first commit, every other step's at the second) and one task repo with two
// commits; as(step, spawn) points every call at that dispatch — the claims a step token of it carries. The AIHub is
// a real AihubClient over a fake transport (no socket), its answers the test's.

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as capsule from '../../src/capsule/index.ts';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { marshal } from '../../../contract/index.ts';
import { ContractVersion, load } from '@polyforge/pf-core/workflow';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { TokenRegistry, type Claims } from '../../../identity/src/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { DEFAULT_PROFILE, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import { stepCallHandler, type DriverReadings, type StepHubContext, type StepDeps, type StepJobInfo } from '../../src/step/index.ts';
import { testDriver } from './driver.ts';

export const T = { timeout: 60_000 };

/** A hand-off body carrying the template's sections in the fixture's pinned language (zh-CN), plus extra headings. */
export function c4Body(...extra: string[]): string {
  let b = '';
  for (const s of [...stepcall.bodySectionsOf(stepcall.LangZhCN), ...extra]) b += '## ' + s + '\n\n' + s + ' 的内容。\n\n';
  return b;
}

/** The fixture lane: develop's step order and gate shape under workflow contract 4 (Go c4Lane). */
export const c4Lane = `max_rewinds: 3
uncounted_rewinds:
  reason_contains: the default branch moved since verification
  max: 1
steps:
  - id: build
  - id: review
    gate: true
    on_fail: { target: build }
  - id: sync
  - id: verification
    gate: true
    waivable: true
    on_fail: { target: build }
  - id: publish
  - id: merge
    resources: { locks: [merge] }
    wrap_attrs: [integration]
`;

/** Go workflowtest.WriteLane: workflow.yaml with the contract header and a minimal definition per step, loaded clean. */
export function writeLane(workflowsDir: string, name: string, front: string): string {
  const dir = join(workflowsDir, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  for (const s of load(dir).lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', s.id + '.md'), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  const { errors } = load(dir);
  if (errors.length > 0) throw new Error(`lane fixture ${name}: ${JSON.stringify(errors)}`);
  return dir;
}

/** git in dir, its trimmed stdout. */
export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/** One exchange the fake AIHub saw. */
export interface HubCall {
  method: string;
  /** the request target (path and query) */
  path: string;
  body: string;
}

/** The fake AIHub's answer to one exchange: a JSON text (200), {status, body}, or a throw (a transport failure). */
export type HubHandler = (c: HubCall) => string | { status: number; body: string };

/** An AihubClient whose exchanges the test answers (a recorded list of calls; handler swappable). */
export class FakeHub {
  calls: HubCall[] = [];
  handler: HubHandler = () => '{}';
  readonly client: AihubClient;
  constructor() {
    this.client = new AihubClient('http://aihub.test', 'hub-key', {
      transport: {
        send: async (x: HubExchange): Promise<HubAnswer> => {
          const c: HubCall = { method: x.method, path: Buffer.from(x.requestURI, 'latin1').toString('utf8'), body: x.body?.toString('utf8') ?? '' };
          this.calls.push(c);
          const a = this.handler(c);
          const { status, body } = typeof a === 'string' ? { status: 200, body: a } : a;
          return { status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(body) };
        },
      },
    });
  }
}

/** The answer of one call, its body decoded. */
export interface Answer {
  code: number;
  body: string;
  res: EngineResponse;
}

export function answerOf(res: EngineResponse): Answer {
  return { code: res.status, body: Buffer.from(res.body).toString('utf8'), res };
}

/** The request a step token's call makes, as the router hands it to the route. */
export function stepRequest(claims: Claims | null, body: string | Uint8Array): RouteRequest {
  return {
    method: 'POST',
    path: '/step/call',
    rawQuery: '',
    params: {},
    headers: {},
    body: typeof body === 'string' ? Buffer.from(body) : body,
    identity: claims === null ? { kind: 'user', profile: '' } : { kind: claims.kind, claims },
    hub: { profile: DEFAULT_PROFILE },
    signal: new AbortController().signal,
  };
}

export interface FixtureOptions {
  /** the driver readings (default: the test transcriptions of D2a/D2d) */
  driver?: Partial<DriverReadings>;
  /** skip the lane, the repo and the execution record (a bare live job) */
  bare?: boolean;
  /** the lane's workflow.yaml after its header (default c4Lane) */
  lane?: string;
}

/** A live work item and the station's step face over it (Go newC4Fixture). */
export class Fixture {
  readonly root: string;
  readonly wi: string;
  readonly capDir: string;
  c1 = '';
  c2 = '';
  readonly hub = new FakeHub();
  readonly tokens = new TokenRegistry();
  readonly jobs = new Map<string, StepJobInfo>();
  readonly cell: StepHubContext;
  readonly deps: StepDeps;
  handler: ReturnType<typeof stepCallHandler>;
  claims: Claims | null = null;
  revoked: Array<[string, string, number]> = [];
  leaseRefusal: string | null = null;
  apiKey = '';

  constructor(wi: string, opts: FixtureOptions = {}) {
    this.root = mkdtempSync(join(tmpdir(), 'pf-e1-'));
    this.wi = wi;
    this.capDir = join(this.root, 'capsules', wi);
    mkdirSync(join(this.capDir, capsule.DirArtifacts), { recursive: true });
    mkdirSync(join(this.capDir, capsule.DirRuntimeState), { recursive: true });
    this.jobs.set(wi, { workItem: wi, slug: 'proj#1', project: 'proj', capsuleDir: this.capDir });
    this.cell = {
      info: (w) => this.jobs.get(w) ?? null,
      hub: this.hub.client,
      checkLease: async (_signal, w, repo) => {
        if (this.leaseRefusal !== null) throw new Error(this.leaseRefusal);
        void w, repo;
      },
      apiKey: () => this.apiKey,
      locateTranscript: null,
    };
    const tokens = this.tokens;
    const revoked = this.revoked;
    this.deps = {
      cell: () => this.cell,
      tokens: {
        revokeDispatch(w: string, step: string, spawnN: number): number {
          revoked.push([w, step, spawnN]);
          return tokens.revokeDispatch(w, step, spawnN);
        },
      },
      driver: testDriver(opts.driver),
    };
    this.handler = stepCallHandler(this.deps);
    if (opts.bare) return;
    writeLane(join(this.capDir, capsule.DirWorkflows), 'develop', opts.lane ?? c4Lane);
    const repo = join(this.capDir, capsule.DirRepos, 'app');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'one');
    this.c1 = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'b.txt'), 'two\nthree\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'two');
    this.c2 = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(
      join(this.capDir, capsule.CapsuleJSON),
      marshal(capsule.Identity, { work_item_id: wi, project: 'proj', bundle_name: 'develop', repos: { app: this.c1 } }),
    );
    const start = new Date(Date.now() - 90_000).toISOString();
    const steps: Record<string, capsule.Step> = {};
    for (const s of ['build', 'review', 'sync', 'verification']) {
      steps[s] = {
        status: capsule.StepInProgress,
        round: 1,
        candidate: 'pi:test/model-' + s,
        step_started_at: start,
        start_heads: { round: 1, heads: { app: s === 'build' ? this.c1 : this.c2 } },
      };
    }
    this.writeExec(steps);
  }

  /** Points every later call at the dispatch (step, spawn): the claims of its step token; its journal line pins zh-CN. */
  as(step: string, spawn: number): Claims {
    this.claims = { cell: DEFAULT_PROFILE, wi: this.wi, step, round: 1, spawnN: spawn, kind: 'step' };
    this.journal({ work_item: this.wi, step_id: step, spawn_n: spawn, language: stepcall.LangZhCN });
    return this.claims;
  }

  /** Appends one spawn-journal line. */
  journal(e: capsule.SpawnJournalEntry): void {
    const p = join(this.capDir, capsule.DirRuntimeState, capsule.SpawnJournalFile);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, marshal(capsule.SpawnJournalEntry, e) + '\n');
  }

  /** One `pf step` call of the current dispatch (Go c4Call): {verb, args} as json.Marshal writes it. */
  async call(verb: string, args: unknown, claims: Claims | null = this.claims): Promise<Answer> {
    return this.callRaw(JSON.stringify({ args, verb }), claims);
  }

  async callRaw(body: string | Uint8Array, claims: Claims | null = this.claims): Promise<Answer> {
    return answerOf(await this.handler(stepRequest(claims, body)));
  }

  handoffDoc(): string {
    try {
      return readFileSync(stepcall.handoffPath(this.capDir), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw e;
    }
  }

  ledger(): Promise<stepcall.Line[]> {
    return stepcall.read(this.capDir);
  }

  writeExec(steps: Record<string, capsule.Step>, extra: capsule.Execution = {}): void {
    writeFileSync(
      join(this.capDir, capsule.ExecutionJSON),
      marshal(capsule.Execution, { work_item_id: this.wi, workflow_status: capsule.WorkflowStatusRunning, ...extra, steps }),
    );
  }

  /** One owner message to step (kind message) at the stamp. */
  ownerSays(step: string, at: string, text: string): Promise<void> {
    return capsule.appendAsk(this.capDir, { at, step, spawn: 1, kind: capsule.AskKindMessage, text, by: 'owner' });
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}
