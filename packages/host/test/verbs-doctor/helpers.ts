// helpers.ts — the doctor tests' fixtures (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli helpers_test.go runPf/newFakeDaemon/cellFront/
// newFakeAihub and verbs_doctor_test.go doctorStatus/doctorFind/
// doctorServerConfig/liveDaemonSocket). The doctor runs in-process (the
// kernel's run with process.env swapped for the run, as Go's runPf swaps
// its env); a fake station answers GET /status (per X-PF-Profile) and
// relays /aihub/<path> to a fake hub handler, on a real unix socket.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../../../apps/pf/src/kernel/index.ts';
import { assertIsolated } from '../../../../apps/pf/test/isolation.ts';

/** A string sink (a Writer). */
export class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** Temp directories removed by cleanup(). */
export class Temps {
  #dirs: string[] = [];
  #servers: Server[] = [];
  dir(prefix = 'c8-'): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    this.#dirs.push(d);
    return d;
  }
  server(s: Server): void {
    this.#servers.push(s);
  }
  async cleanup(): Promise<void> {
    for (const s of this.#servers) await new Promise<void>((res) => s.close(() => res()));
    for (const d of this.#dirs) rmSync(d, { recursive: true, force: true });
    this.#dirs = [];
    this.#servers = [];
  }
}

/**
 * One in-process pf run (Go runPf): env over a fresh temp HOME, XDG_CONFIG_HOME and data dir (a caller's env
 * that names none still never derives a path from the machine's home); process.env is swapped for the run.
 */
export async function runPf(argv: string[], env: Record<string, string>, opts: { cwd?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const root = mkdtempSync(join(tmpdir(), 'c8-run-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data'), ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  try {
    assertIsolated(full, 'verbs-doctor/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => Buffer.alloc(0) }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? '/' });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

/** The --json report as tests read it (Go doctorDoc). */
export interface DoctorDoc {
  ok: boolean;
  checks: { name: string; status: string; detail: string; cell?: string }[];
  cells?: Record<string, { harnesses?: Record<string, unknown>; execution_disabled?: string; probe_error?: string }>;
}

/** Go doctorStatus: `pf --json doctor …`, the decoded report. */
export async function doctorJSON(env: Record<string, string>, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string; doc: DoctorDoc }> {
  const r = await runPf(['--json', 'doctor', ...args], env);
  let doc: DoctorDoc;
  try {
    doc = JSON.parse(r.stdout.trim()) as DoctorDoc;
  } catch (e) {
    throw new Error(`doctor --json is not the pinned {ok, checks} shape: ${(e as Error).message} (stdout ${JSON.stringify(r.stdout)} stderr ${JSON.stringify(r.stderr)})`);
  }
  return { ...r, doc };
}

/** Go doctorFind: the check with the given name (first; cell narrows to one Cell's row). */
export function find(doc: DoctorDoc, name: string, cell?: string): { status: string; detail: string } {
  const c = doc.checks.find((x) => x.name === name && (cell === undefined || (x.cell ?? '') === cell));
  if (!c) throw new Error(`no check named ${JSON.stringify(name)}${cell !== undefined ? ' for Cell ' + cell : ''} in ${JSON.stringify(doc.checks.map((x) => x.name))}`);
  return { status: c.status, detail: c.detail };
}

/** One request the fake station saw. */
export interface Seen {
  method: string;
  path: string;
  profile: string;
}

/** The fake hub: answers one /aihub request (path without the /aihub prefix). */
export type HubHandler = (req: { method: string; path: string; query: URLSearchParams; profile: string; body: string }) => { status?: number; body: string; hijack?: boolean } | undefined;

/** The fake station's options. */
export interface StationOptions {
  /** GET /status per profile ("" = the default Cell / Host route): the JSON body, or undefined for 404 */
  status?: (profile: string, harnesses: boolean) => string | undefined;
  hub?: HubHandler;
}

/** A fake station on a unix socket. */
export interface Station {
  socket: string;
  seen: Seen[];
}

/** Go's fake daemon status document (liveDaemonSocketLanes): machine id, the step PATH (with a pf), the lane set. */
export function statusDoc(machineID: string, opts: { workflowsDir?: string; stepPath?: string; jobs?: string[]; extra?: Record<string, unknown> } = {}): string {
  return JSON.stringify({
    machine_id: machineID,
    auto: false,
    shutting_down: false,
    env_names: ['HOME', 'PATH'],
    command_path: process.env.PATH ?? '',
    step_path: opts.stepPath ?? process.env.PATH ?? '',
    workflows_dir: opts.workflowsDir ?? '',
    jobs: (opts.jobs ?? []).map((wi) => ({ work_item_id: wi, status: 'running' })),
    queue: { pending: 0, running: 0, max_concurrent: 1 },
    reload: {},
    ...opts.extra,
  });
}

/** Starts a fake station (Go newFakeDaemon + cellFront): GET /status and /aihub/<path>. */
export async function fakeStation(t: Temps, opts: StationOptions): Promise<Station> {
  const dir = t.dir('c8-sock-');
  const socket = join(dir, 's.sock');
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://daemon');
      const profile = String(req.headers['x-pf-profile'] ?? '');
      seen.push({ method: req.method ?? '', path: url.pathname + url.search, profile });
      const send = (status: number, body: string) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
      };
      if (url.pathname.startsWith('/aihub/')) {
        const a = opts.hub?.({ method: req.method ?? '', path: url.pathname.slice('/aihub'.length), query: url.searchParams, profile, body: Buffer.concat(chunks).toString('utf8') });
        if (a === undefined) return send(404, '{"code":"CORE-404","detail":"not found"}');
        if (a.hijack) return void req.socket.destroy(); // a transport failure mid-exchange (Go: hijackClose)
        return send(a.status ?? 200, a.body);
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const body = opts.status?.(profile, url.searchParams.get('harnesses') === '1');
        if (body === undefined) return send(404, '{"code":"DAEMON-404","detail":"no such Cell"}');
        return send(200, body);
      }
      send(404, '404 page not found\n');
    });
  });
  await new Promise<void>((res) => server.listen(socket, () => res()));
  t.server(server);
  return { socket, seen };
}

/** Go aiSever's hub: per-project GET /api/v1/projects/<name>/ready-queue (known → 200, else 404), `{}` for the rest. */
export function readyQueueHub(known: Set<string>, status = 0, body = ''): HubHandler {
  return ({ path }) => {
    const m = /^\/api\/v1\/projects\/([^/]+)\/ready-queue$/.exec(path);
    if (m) {
      if (status !== 0) return { status, body };
      const name = decodeURIComponent(m[1]!);
      if (known.has(name)) return { body: `{"project":"${name}","items":[],"running":[],"paused":[]}` };
      return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
    }
    return { body: '{}' };
  };
}

/** A scratch machine: HOME, XDG_CONFIG_HOME/polyforge/cli.toml with the socket and one workspace per project. */
export interface Machine {
  env: Record<string, string>;
  root: string;
  cfgPath: string;
  home: string;
  ws: Record<string, string>;
}

/** Go doctorServerConfig: a cli.toml pointing at socket with one live mapped workspace per project (extra appended verbatim). */
export function machine(t: Temps, socket: string, projects: string[], extra = ''): Machine {
  const root = t.dir('c8-m-');
  const xdg = join(root, 'xdg');
  const home = join(root, 'home');
  mkdirSync(join(xdg, 'polyforge'), { recursive: true });
  mkdirSync(home, { recursive: true });
  let b = `server = "http://hub.invalid"\napi_key = "k_ok"\ndaemon_socket = "${socket}"\n`;
  const ws: Record<string, string> = {};
  for (const p of projects) {
    ws[p] = join(root, 'ws-' + p);
    mkdirSync(ws[p], { recursive: true });
    b += `\n[workspace."${ws[p]}"]\nprojects = ["${p}"]\n`;
  }
  b += extra;
  const cfgPath = join(xdg, 'polyforge', 'cli.toml');
  writeFileSync(cfgPath, b, { mode: 0o600 });
  return { env: { XDG_CONFIG_HOME: xdg, HOME: home, POLYFORGE_DATA_DIR: join(root, 'data') }, root, cfgPath, home, ws };
}

import { dirname } from 'node:path';
import { CodeDefinitionMissing, ContractVersion, load } from '@polyforge/pf-core/workflow';

/** Go workflowtest.WriteLaneUnchecked via writeLane: a lane under root with its missing definitions filled. */
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const body = front.split(/(?<=\n)/).filter((l) => !l.startsWith('name: ')).join('');
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + body);
  const { lane, errors } = load(dir);
  for (const e of errors) {
    if (e.code !== CodeDefinitionMissing) continue;
    const id = e.file.slice(e.file.lastIndexOf('/') + 1).replace(/\.md$/, '');
    const vars = [...(lane?.step(id)?.vars?.keys() ?? [])].sort();
    let def = `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`;
    for (const v of vars) def += `{{${v}}}\n`;
    mkdirSync(dirname(e.file), { recursive: true });
    writeFileSync(e.file, def);
  }
  return dir;
}

/** A dead socket path (nothing listens). */
export function deadSocket(t: Temps): string {
  return join(t.dir('c8-dead-'), 'dead.sock');
}
