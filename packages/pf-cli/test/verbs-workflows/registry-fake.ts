// registry-fake.ts — the bench of the `pf workflows` registry tests (polyforge#286 dev.31 REG-CLI): a fake station on
// a unix socket (GET /status names the built-in lanes root and the station's version, GET /profiles an empty index,
// /aihub/<path> the fake AIHub with the prefix stripped, as the station's proxy relays it), an in-memory AIHub
// workflow registry with the rules of internal/common/api/workflows.go that the CLI meets (base, name taken,
// tombstones, same content, hash check, installs, the unclaimed re-pin), and pf run as a child process
// (node --conditions=source over src/main.ts) whose environment is a temp HOME/XDG/data dir and the station's socket
// only — never the test process's own.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, 'pf-child.ts');

/** One request the fake AIHub saw (path without /aihub, query included). */
export interface HubReq {
  method: string;
  path: string;
  body: string;
}

interface Version {
  name: string;
  version: number;
  content_hash: string;
  contract: number;
  built_against?: string;
  size: number;
  policy_summary?: unknown;
  published_at: string;
  archive: Buffer;
}

interface Wf {
  name: string;
  /** lane or schedule (a schedule only where kindAware) */
  kind: 'lane' | 'schedule';
  publisher_user_id: string;
  publisher_name: string;
  derived_from: string | null;
  status: 'active' | 'deleted';
  created_at: string;
  deleted_at?: string;
  versions: Version[];
}

interface Install {
  /** a schedule's project id (AIHub answers its prj_ id, not the name the caller used); absent for a lane's */
  project_id?: string;
  name: string;
  version: number;
  content_hash: string;
  installed_by: string;
  installed_at: string;
}

/** A work item pinned to a public version (for the install's unclaimed re-pin). */
export interface PinnedItem {
  id: string;
  project: string;
  name: string;
  version: number;
  claimed: boolean;
}

const T0 = '2026-12-05T12:00:00Z';

/** The in-memory registry. absent: every registry route answers the router's plain-text 404 (an older AIHub). */
export class FakeRegistry {
  absent = false;
  /** false: an AIHub that keeps no schedules — it ignores ?kind= and echoes no kind */
  kindAware = true;
  /**
   * GET /api/v1/fleet/live (the registry absence probe): 404 the router's plain text (a program before the registry),
   * 200 an empty live view (a current program), anything else a typed failure of that status
   */
  fleetLive = 404;
  workflows = new Map<string, Wf>();
  /** the lane installs by name (one per AIHub) */
  laneInstalls = new Map<string, Install>();
  /** the schedule installs by project/name */
  installs = new Map<string, Install>();
  items: PinnedItem[] = [];
  /** null: an AIHub without the market (plain-text 404); false: closed; true: open */
  market: boolean | null = false;
  /** an override answer for the next request matching (method, path prefix) */
  forced: { method: string; prefix: string; status: number; body: string }[] = [];

  /** seed: a published version straight into the store (archive bytes as encodeWorkflowArchive made them). */
  seed(name: string, archive: Buffer, opts: { publisher?: string; derivedFrom?: string | null; policy?: unknown; kind?: 'lane' | 'schedule'; contract?: number } = {}): number {
    let w = this.workflows.get(name);
    if (!w) {
      w = {
        name, kind: opts.kind ?? 'lane', publisher_user_id: opts.publisher ?? 'usr_owner', publisher_name: 'Owner', derived_from: opts.derivedFrom ?? null, status: 'active',
        created_at: T0, versions: [],
      };
      this.workflows.set(name, w);
    }
    const v: Version = {
      name, version: w.versions.length + 1, content_hash: 'sha256:' + createHash('sha256').update(archive).digest('hex'), contract: opts.contract ?? 1,
      built_against: 'v0.3.0-test', size: archive.length, published_at: T0, archive, ...(opts.policy !== undefined ? { policy_summary: opts.policy } : {}),
    };
    w.versions.push(v);
    return v.version;
  }

  private meta(v: Version): Record<string, unknown> {
    const { archive: _a, ...rest } = v;
    void _a;
    return rest;
  }

  private wfJSON(w: Wf, versions: boolean): Record<string, unknown> {
    const latest = w.versions[w.versions.length - 1];
    return {
      name: w.name, ...(this.kindAware ? { kind: w.kind } : {}), publisher_user_id: w.publisher_user_id, publisher_name: w.publisher_name, derived_from: w.derived_from, status: w.status,
      created_at: w.created_at, ...(w.deleted_at ? { deleted_at: w.deleted_at, deleted_by: 'usr_owner' } : {}),
      latest_version: latest?.version ?? 0, ...(latest ? { latest: this.meta(latest) } : {}), ...(versions ? { versions: w.versions.map((v) => this.meta(v)) } : {}),
    };
  }

  private visible(w: Wf | undefined): w is Wf {
    return w !== undefined;
  }

  private installJSON(i: Install): Record<string, unknown> {
    const w = this.workflows.get(i.name)!;
    return { ...i, ...(this.kindAware ? { kind: w.kind } : {}), status: w.status, latest_version: w.versions.length };
  }

  private marketJSON(w: Wf, versions: boolean): Record<string, unknown> {
    const latest = w.versions[w.versions.length - 1];
    return {
      name: w.name, publisher_name: w.publisher_name, created_at: w.created_at, latest_version: latest?.version ?? 0,
      ...(latest ? { latest: this.meta(latest) } : {}), ...(versions ? { versions: w.versions.map((v) => this.meta(v)) } : {}),
    };
  }

  /** handle: one request (path without /aihub) → status and body. */
  handle(r: HubReq): { status: number; body: string | Buffer } {
    const f = this.forced.findIndex((x) => x.method === r.method && r.path.startsWith(x.prefix));
    if (f >= 0) {
      const [x] = this.forced.splice(f, 1);
      return { status: x!.status, body: x!.body };
    }
    const err = (status: number, code: string, detail: string, reason?: string) => ({
      status, body: JSON.stringify({ code, detail, ...(reason ? { extra: { reason } } : {}) }),
    });
    const ok = (v: unknown, status = 200) => ({ status, body: JSON.stringify(v) });
    const url = new URL('http://h' + r.path);
    const p = url.pathname;
    if (r.method === 'GET' && p === '/api/v1/fleet/live') {
      if (this.fleetLive === 404) return { status: 404, body: '404 page not found\n' };
      if (this.fleetLive === 200) return ok({ as_of: T0, stale_after_seconds: 60, drop_after_seconds: 300, admin_view: false, machines: [] });
      return err(this.fleetLive, 'HTTP-' + this.fleetLive, 'fake failure');
    }
    const registry = p.startsWith('/api/v1/workflows') || p.startsWith('/api/v1/workflow-archives/') || /^\/api\/v1\/projects\/[^/]+\/workflows/.test(p) ||
      p.startsWith('/api/v1/lane-installs') || p.startsWith('/api/v1/market');
    if (!registry) return err(404, 'CORE-404', 'no such route in the fake');
    if (this.absent) return { status: 404, body: '404 page not found\n' };
    let m: RegExpExecArray | null;
    if (p.startsWith('/api/v1/market')) {
      if (this.market === null) return { status: 404, body: '404 page not found\n' };
      if (r.method === 'GET' && p === '/api/v1/market') return ok({ open: this.market });
      if (r.method === 'PUT' && p === '/api/v1/market') {
        this.market = (JSON.parse(r.body) as { open: boolean }).open;
        return ok({ open: this.market });
      }
      if (!this.market) return err(404, 'CORE-404', 'the market is closed', 'MARKET_CLOSED');
      const listed = (w: Wf | undefined): w is Wf => w !== undefined && w.kind === 'lane' && w.status === 'active';
      if (r.method === 'GET' && p === '/api/v1/market/workflows') {
        return ok({ workflows: [...this.workflows.values()].filter(listed).sort((a, b) => (a.name < b.name ? -1 : 1)).map((w) => this.marketJSON(w, false)) });
      }
      if (r.method === 'GET' && (m = /^\/api\/v1\/market\/workflows\/([^/]+)$/.exec(p))) {
        const w = this.workflows.get(m[1]!);
        return listed(w) ? ok(this.marketJSON(w, true)) : err(404, 'CORE-404', `workflow "${m[1]}"`);
      }
      if (r.method === 'GET' && (m = /^\/api\/v1\/market\/workflows\/([^/]+)\/versions\/([^/]+)$/.exec(p))) {
        const w = this.workflows.get(m[1]!);
        const v = listed(w) ? w.versions.find((x) => String(x.version) === m![2]) : undefined;
        return v ? ok(this.meta(v)) : err(404, 'CORE-404', 'version not found');
      }
      if (r.method === 'GET' && (m = /^\/api\/v1\/market\/archives\/([0-9a-f]{64})$/.exec(p))) {
        for (const w of this.workflows.values()) for (const v of w.versions) if (listed(w) && v.content_hash === 'sha256:' + m[1]) return { status: 200, body: v.archive };
        return err(404, 'CORE-404', 'archive not found');
      }
      return err(404, 'CORE-404', 'no such market route in the fake');
    }
    if (p === '/api/v1/lane-installs' && r.method === 'GET') {
      return ok({ kind: 'lane', installs: [...this.laneInstalls.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).map((i) => this.installJSON(i)) });
    }
    if ((m = /^\/api\/v1\/lane-installs\/([^/]+)$/.exec(p))) {
      const name = m[1]!;
      if (r.method === 'PUT') {
        const req = (r.body === '' ? {} : JSON.parse(r.body)) as { version?: number; repin_unclaimed?: boolean };
        const w = this.workflows.get(name);
        if (!this.visible(w)) return err(404, 'CORE-404', `workflow "${name}"`);
        if (w.kind !== 'lane') return err(409, 'CORE-409', `workflow ${name} is a ${w.kind}`, 'WORKFLOW_KIND_MISMATCH');
        if (w.status === 'deleted') return err(409, 'CORE-409', `workflow ${name} is deleted`, 'WORKFLOW_DELETED');
        const v = req.version ? w.versions.find((x) => x.version === req.version) : w.versions[w.versions.length - 1];
        if (!v) return err(404, 'CORE-404', 'version not found');
        const install: Install = { name, version: v.version, content_hash: v.content_hash, installed_by: 'usr_owner', installed_at: T0 };
        this.laneInstalls.set(name, install);
        const repinned: string[] = [];
        if (req.repin_unclaimed) {
          for (const it of this.items) {
            if (it.name === name && it.version !== v.version && !it.claimed) {
              it.version = v.version;
              repinned.push(it.id);
            }
          }
        }
        return ok({ install: this.installJSON(install), repinned });
      }
      if (r.method === 'DELETE') {
        const i = this.laneInstalls.get(name);
        if (!i) return err(404, 'CORE-404', `lane ${name} is not installed`);
        this.laneInstalls.delete(name);
        return ok(this.installJSON(i));
      }
    }
    if (r.method === 'GET' && p === '/api/v1/workflows') {
      const all = url.searchParams.get('include_deleted') === '1';
      const kind = this.kindAware ? url.searchParams.get('kind') ?? 'lane' : 'lane';
      return ok({ ...(this.kindAware ? { kind } : {}), workflows: [...this.workflows.values()].filter((w) => this.visible(w) && w.kind === kind && (all || w.status === 'active')).sort((a, b) => (a.name < b.name ? -1 : 1)).map((w) => this.wfJSON(w, false)) });
    }
    if ((m = /^\/api\/v1\/workflows\/([^/]+)$/.exec(p))) {
      const w = this.workflows.get(m[1]!);
      if (!this.visible(w)) return err(404, 'CORE-404', `workflow "${m[1]}"`);
      if (r.method === 'GET') return ok(this.wfJSON(w, true));
      if (r.method === 'DELETE') {
        if (w.status === 'active') {
          w.status = 'deleted';
          w.deleted_at = T0;
        }
        return ok(this.wfJSON(w, false));
      }
    }
    if (r.method === 'GET' && (m = /^\/api\/v1\/workflows\/([^/]+)\/versions\/([^/]+)$/.exec(p))) {
      const w = this.workflows.get(m[1]!);
      const v = this.visible(w) ? w.versions.find((x) => String(x.version) === m![2]) : undefined;
      if (!v) return err(404, 'CORE-404', 'version not found');
      return ok(this.meta(v));
    }
    if (r.method === 'GET' && (m = /^\/api\/v1\/workflow-archives\/([0-9a-f]{64})$/.exec(p))) {
      for (const w of this.workflows.values()) for (const v of w.versions) if (this.visible(w) && v.content_hash === 'sha256:' + m[1]) return { status: 200, body: v.archive };
      return err(404, 'CORE-404', 'archive not found');
    }
    if (r.method === 'POST' && (m = /^\/api\/v1\/workflows\/([^/]+)\/versions$/.exec(p))) {
      const req = JSON.parse(r.body) as { base: number; kind?: string; install?: boolean; derived_from?: string; contract: number; built_against?: string; content_hash: string; policy_summary?: unknown; archive: string };
      const known = new Set(['base', 'kind', 'install', 'derived_from', 'contract', 'built_against', 'content_hash', 'policy_summary', 'archive']);
      const unknown = Object.keys(req).find((k) => !known.has(k));
      if (unknown !== undefined) return err(400, 'CORE-400', `invalid JSON body: json: unknown field "${unknown}"`);
      if (req.install && req.base !== 0) return err(400, 'CORE-400', 'install rides a new lane\'s first publish only');
      const archive = Buffer.from(req.archive, 'base64');
      const hash = 'sha256:' + createHash('sha256').update(archive).digest('hex');
      if (hash !== req.content_hash) return err(400, 'CORE-400', 'the archive does not hash to content_hash', 'WORKFLOW_HASH_MISMATCH');
      const w = this.workflows.get(m[1]!);
      if (req.base === 0 && w) return err(409, 'CORE-409', `workflow ${m[1]} exists`, 'WORKFLOW_NAME_TAKEN');
      if (req.base > 0 && !w) return err(404, 'CORE-404', `workflow ${m[1]} not found`);
      if (w && w.status === 'deleted') return err(409, 'CORE-409', `workflow ${m[1]} is deleted`, 'WORKFLOW_DELETED');
      if (w && req.base !== w.versions.length) return err(409, 'CORE-409', `base ${req.base} is not the newest version ${w.versions.length}`, 'WORKFLOW_BASE_STALE');
      if (w && w.versions.some((v) => v.content_hash === hash)) return err(409, 'CORE-409', 'same content', 'WORKFLOW_SAME_CONTENT');
      if (w && req.kind && req.kind !== w.kind) return err(409, 'CORE-409', 'another kind', 'WORKFLOW_KIND_MISMATCH');
      const n = this.seed(m[1]!, archive, { kind: req.kind === 'schedule' && this.kindAware ? 'schedule' : 'lane', derivedFrom: req.derived_from ?? null, policy: req.policy_summary });
      const v = this.workflows.get(m[1]!)!.versions[n - 1]!;
      if (n === 1 && req.install) this.laneInstalls.set(m[1]!, { name: m[1]!, version: 1, content_hash: v.content_hash, installed_by: 'usr_owner', installed_at: T0 });
      if (req.built_against) v.built_against = req.built_against;
      else delete v.built_against;
      return ok(this.meta(v), 201);
    }
    if ((m = /^\/api\/v1\/projects\/([^/]+)\/workflows$/.exec(p)) && r.method === 'GET') {
      const kind = this.kindAware ? url.searchParams.get('kind') ?? 'lane' : 'lane';
      if (this.kindAware && kind !== 'schedule') return err(400, 'CORE-400', 'a project installs schedules only');
      return ok({ ...(this.kindAware ? { kind } : {}), installs: [...this.installs.values()].filter((i) => i.project_id === `prj_${m![1]}` && this.workflows.get(i.name)!.kind === kind).sort((a, b) => (a.name < b.name ? -1 : 1)).map((i) => this.installJSON(i)) });
    }
    if ((m = /^\/api\/v1\/projects\/([^/]+)\/workflows\/([^/]+)$/.exec(p))) {
      const [project, name] = [m[1]!, m[2]!];
      const key = `${project}/${name}`;
      if (r.method === 'PUT') {
        const req = (r.body === '' ? {} : JSON.parse(r.body)) as { version?: number; repin_unclaimed?: boolean };
        const w = this.workflows.get(name);
        if (!this.visible(w)) return err(404, 'CORE-404', `workflow "${name}"`);
        if (w.kind === 'lane') return err(409, 'CORE-409', `workflow ${name} is a lane`, 'WORKFLOW_KIND_MISMATCH');
        if (w.status === 'deleted') return err(409, 'CORE-409', `workflow ${name} is deleted`, 'WORKFLOW_DELETED');
        const v = req.version ? w.versions.find((x) => x.version === req.version) : w.versions[w.versions.length - 1];
        if (!v) return err(404, 'CORE-404', 'version not found');
        const install: Install = { project_id: `prj_${project}`, name, version: v.version, content_hash: v.content_hash, installed_by: 'usr_owner', installed_at: T0 };
        this.installs.set(key, install);
        const repinned: string[] = [];
        if (req.repin_unclaimed) {
          for (const it of this.items) {
            if (it.project === project && it.name === name && it.version !== v.version && !it.claimed) {
              it.version = v.version;
              repinned.push(it.id);
            }
          }
        }
        return ok({ install: this.installJSON(install), repinned });
      }
      if (r.method === 'DELETE') {
        const i = this.installs.get(key);
        if (!i) return err(404, 'CORE-404', `${name} is not installed in ${project}`);
        this.installs.delete(key);
        return ok(this.installJSON(i));
      }
    }
    return err(404, 'CORE-404', 'no such registry route in the fake');
  }
}

/** A fake station over a registry: its socket, the AIHub requests it relayed, the station requests, and its close. */
export interface Bench {
  root: string;
  socket: string;
  reg: FakeRegistry;
  hub: HubReq[];
  /** a scratch directory of the test (removed by close) */
  dir: string;
  close(): Promise<void>;
}

/** startBench: a fake station whose built-in lanes root is root (created by the caller under bench.dir via lanesRoot). */
export async function startBench(reg = new FakeRegistry()): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), 'd31-regcli-'));
  const root = join(dir, 'workflows');
  mkdirSync(join(root, '_shared'), { recursive: true });
  const socket = join(dir, 'polyforge.sock');
  const b: Bench = {
    root, socket, reg, hub: [], dir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobs: [], machine_id: 'm', version: 'v0.3.0-test', workflows_dir: root }));
        return;
      }
      if (req.method === 'GET' && url === '/profiles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"profiles":[],"index":[]}');
        return;
      }
      if (!url.startsWith('/aihub/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"code":"DAEMON-404","detail":"no such route"}');
        return;
      }
      const r: HubReq = { method: req.method ?? '', path: url.slice('/aihub'.length), body: Buffer.concat(chunks).toString('utf8') };
      b.hub.push(r);
      const a = reg.handle(r);
      res.writeHead(a.status, { 'Content-Type': Buffer.isBuffer(a.body) ? 'application/octet-stream' : a.body.startsWith('{') ? 'application/json' : 'text/plain; charset=utf-8' });
      res.end(a.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return b;
}

/** writeLane: a lane directory dir/<name>/ from path → text. */
export function writeLane(parent: string, name: string, files: Record<string, string>): string {
  const dir = join(parent, name);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

/** A minimal custom lane that passes validate and check (one budgeted step with its own definition). */
export function laneFiles(name: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'workflow.yaml': `contract: 1\nname: ${name}\ndescription: ${name} (a custom lane)\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n`,
    'steps/work.md': '---\nname: work\ndescription: Do the work.\n---\n\nDo the work the work item asks for.\n',
    'README.md': `# ${name}\n\nA custom lane.\n`,
    ...extra,
  };
}

/** One pf run: argv, exit code, stdout, stderr. */
export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * pf: one child pf over the bench. Its whole environment: PATH, a temp HOME, XDG_CONFIG_HOME (a cli.toml naming no
 * real AIHub), XDG_DATA_HOME, POLYFORGE_DATA_DIR, TMPDIR and PF_DAEMON_SOCKET = the bench's socket, plus env.
 */
export function pf(b: Bench, argv: string[], opts: { env?: Record<string, string>; cwd?: string } = {}): Promise<Ran> {
  const home = join(b.dir, 'home');
  const xdg = join(b.dir, 'xdg');
  mkdirSync(join(xdg, 'polyforge'), { recursive: true });
  writeFileSync(join(xdg, 'polyforge', 'cli.toml'), 'server = "http://registry.invalid:1"\nuser_id = "usr_owner"\n');
  for (const d of ['home', 'data', 'pfdata', 'tmp']) mkdirSync(join(b.dir, d), { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(b.dir, 'data'), POLYFORGE_DATA_DIR: join(b.dir, 'pfdata'),
    TMPDIR: join(b.dir, 'tmp'), PF_DAEMON_SOCKET: b.socket, ...(opts.env ?? {}),
  };
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--conditions=source', CHILD, ...argv], { cwd: opts.cwd ?? home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (c: Buffer) => out.push(c));
    p.stderr.on('data', (c: Buffer) => err.push(c));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

/** sent: the AIHub requests as "METHOD path". */
export function sent(b: Bench): string[] {
  return b.hub.map((r) => `${r.method} ${r.path}`);
}
