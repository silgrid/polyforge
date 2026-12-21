// helpers.ts — the doctor tests' fixtures (Go:
// internal/polyforge/cli helpers_test.go runPf/newFakeDaemon/cellFront/
// newFakeAihub and verbs_doctor_test.go doctorStatus/doctorFind/
// doctorServerConfig/liveDaemonSocket). The doctor runs in-process (the
// kernel's run with process.env swapped for the run, as Go's runPf swaps
// its env); a fake station answers GET /status (per X-PF-Profile) and
// relays /aihub/<path> to a fake hub handler, on a real unix socket.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { HubHandler } from '../../../../conformance/doctor-station.mts';
export { fakeStation, type HubHandler, type Seen, type Station, type StationOptions } from '../../../../conformance/doctor-station.mts';
import { tmpdir } from 'node:os';
import { configFile, type ProjectSettings } from '@polyforge/settings';
import { join } from 'node:path';
import { runPf } from '../../../../conformance/doctor-runner.mts';
export { runPf };

/** Temp directories removed by cleanup(). */
export class Temps {
  #dirs: string[] = [];
  #servers: { close(done: () => void): void }[] = [];
  dir(prefix = 'c8-'): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    this.#dirs.push(d);
    return d;
  }
  server(s: { close(done: () => void): void }): void {
    this.#servers.push(s);
  }
  async cleanup(): Promise<void> {
    for (const s of this.#servers) await new Promise<void>((res) => s.close(() => res()));
    for (const d of this.#dirs) rmSync(d, { recursive: true, force: true });
    this.#dirs = [];
    this.#servers = [];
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

/** Go aiSever's hub: per-project GET /api/v1/projects/<name>/ready-queue (known → 200, else 404), `{}` for the rest. */
export function readyQueueHub(known: Set<string>, status = 0, body = ''): HubHandler {
  return ({ path }) => {
    if (status !== 0) return { status, body };
    const m = /^\/api\/v1\/projects\/([^/]+)\/ready-queue$/.exec(path);
    if (m) {
      const name = decodeURIComponent(m[1]!);
      if (known.has(name)) return { body: `{"project":"${name}","items":[],"running":[],"paused":[]}` };
      return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
    }
    return { body: '{}' };
  };
}

/** A fake AIHub serving project settings (GET project) and ready queues for known projects. */
export function settingsHub(settings: Record<string, Record<string, unknown>>, known = new Set<string>()): HubHandler {
  return ({ method, path, body }) => {
    const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(path);
    if (project) {
      const name = decodeURIComponent(project[1]!);
      if (!known.has(name) && !(name in settings)) return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
      return { body: JSON.stringify({ id: name, name, status: 'active', settings: settings[name] ?? {}, settings_rev: 1 }) };
    }
    const put = /^\/api\/v1\/projects\/([^/]+)\/settings$/.exec(path);
    if (put && method === 'PUT') {
      const name = decodeURIComponent(put[1]!);
      const parsed = JSON.parse(body) as { settings: Record<string, unknown> };
      settings[name] = parsed.settings;
      return { body: JSON.stringify({ id: name, name, status: 'active', settings: settings[name], settings_rev: 2 }) };
    }
    const m = /^\/api\/v1\/projects\/([^/]+)\/ready-queue$/.exec(path);
    if (m) {
      const name = decodeURIComponent(m[1]!);
      if (known.has(name)) return { body: `{"project":"${name}","items":[],"running":[],"paused":[]}` };
      return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
    }
    return { body: '{}' };
  };
}

/** Each machine has a private home and configuration directory. */
export interface Machine {
  env: Record<string, string>;
  root: string;
  cfgPath: string;
  home: string;
  ws: Record<string, string>;
}

export async function setProject(m: Machine, settings: Partial<ProjectSettings>) {
  const f = configFile(m.cfgPath), section = { workspace: m.ws.polyforge! };
  await f.update(section, { project: { polyforge: { hub: 'default', ...settings } } }, f.read(section));
}

export function twoHubs(socket: string, wsD: string, wsA: string) {
  return `[host]
socket = "${socket}"
[hub.default]
server = "http://d.invalid"
api_key = "k"
[hub.alpha]
server = "http://a.invalid"
api_key = "ka"
[workspace."${wsD}"]
name = "wsd"
project.dproj = { hub = "default", memory_policy = { record = ["r"] } }
[workspace."${wsA}"]
name = "wsa"
project.aproj = { hub = "alpha", memory_policy = { record = ["r"] } }
`;
}

export function machine(t: Temps, socket: string, projects: string[], host = ''): Machine {
  const root = t.dir('c8-m-');
  const xdg = join(root, 'xdg');
  const home = join(root, 'home');
  mkdirSync(join(xdg, 'polyforge'), { recursive: true });
  mkdirSync(home, { recursive: true });
  let b = `[host]\nsocket = "${socket}"\n${host}\n[hub.default]\nserver = "http://hub.invalid"\napi_key = "k_ok"\n`;
  const ws: Record<string, string> = {};
  for (const p of projects) {
    ws[p] = join(root, 'ws-' + p);
    mkdirSync(ws[p], { recursive: true });
    b += `\n[workspace."${ws[p]}"]\nname = "ws-${p}"\n[workspace."${ws[p]}".project.${p}]\nhub = "default"\n`;
  }
  const cfgPath = join(xdg, 'polyforge', 'config.toml');
  writeFileSync(cfgPath, b, { mode: 0o600 });
  return { env: { XDG_CONFIG_HOME: xdg, HOME: home, POLYFORGE_DATA_DIR: join(root, 'data') }, root, cfgPath, home, ws };
}

import { LANE_FORMAT } from '@polyforge/contract';
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const body = front.replace(/\{ id: ([a-z-]+) \}/g, '{ id: $1, run: session, brief: brief.md }');
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: ${LANE_FORMAT}\nlane: ${name}\nsummary: test lane ${name}\n${body}---\n`);
  writeFileSync(join(dir, 'brief.md'), 'Work on the ticket.');
  return dir;
}

/** A dead socket path (nothing listens). */
export function deadSocket(t: Temps): string {
  return join(t.dir('c8-dead-'), 'dead.sock');
}


/** Read one package lane's files as the workflow service's content library stores them. */
function laneFiles(factory: string, name: string): Record<string, string> {
  const dir = join(factory, name);
  const md = readFileSync(join(dir, 'LANE.md'), 'utf8');
  const close = md.indexOf('\n---', 3);
  const header = (close < 0 ? '' : md.slice(0, close)).split('\n').map((line) => line.replace(/#.*$/, '')).join('\n');
  const files: Record<string, string> = { 'LANE.md': md };
  for (const m of header.matchAll(/\bbrief:\s*([A-Za-z0-9_./-]+)/g)) {
    const brief = m[1]!;
    const base = brief.startsWith('_shared/') ? factory : dir;
    files[brief] = readFileSync(join(base, brief), 'utf8');
  }
  return files;
}

function laneContentHash(files: Record<string, string>): string {
  const hash = createHash('sha256');
  const names = Object.keys(files).map((name) => Buffer.from(name)).sort(Buffer.compare);
  for (const name of names) {
    const content = Buffer.from(files[name.toString()]!);
    hash.update(`${name.length}:`).update(name).update(`\0${content.length}:`).update(content);
  }
  return 'sha256:' + hash.digest('hex');
}

function installedPaths(workspace: string) {
  const installed = join(workspace, '.polyforge', 'workflows', '_installed');
  return { installed, manifest: join(installed, 'manifest.json'), content: join(installed, 'content') };
}

function readManifest(workspace: string): { format: 1; builtins: Record<string, { state: string; hash?: string; versionLabel?: string }> } {
  const { manifest } = installedPaths(workspace);
  try {
    return JSON.parse(readFileSync(manifest, 'utf8'));
  } catch {
    return { format: 1, builtins: {} };
  }
}

function writeManifest(workspace: string, manifest: { format: 1; builtins: Record<string, { state: string; hash?: string; versionLabel?: string }> }) {
  const { manifest: path } = installedPaths(workspace);
  mkdirSync(join(workspace, '.polyforge', 'workflows', '_installed'), { recursive: true });
  writeFileSync(path, JSON.stringify(manifest));
}

function storeLane(workspace: string, factory: string, name: string) {
  const files = laneFiles(factory, name);
  const hash = laneContentHash(files);
  const hex = hash.slice(7);
  const dir = join(installedPaths(workspace).content, hex);
  if (!existsSync(join(dir, 'LANE.md'))) {
    for (const [path, body] of Object.entries(files)) {
      const dest = join(dir, path);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, body);
    }
  }
  return { hash, versionLabel: `sha256:${hex.slice(0, 12)}` };
}

/** Mirror station initialization in a test workspace: install every valid package seed once. */
export function initializeLanes(workspace: string, factory: string) {
  const { manifest: manifestPath } = installedPaths(workspace);
  if (existsSync(manifestPath)) return;
  const builtins: Record<string, { state: string; hash?: string; versionLabel?: string }> = {};
  for (const entry of readdirSync(factory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    try {
      const meta = storeLane(workspace, factory, entry.name);
      builtins[entry.name] = { state: 'installed', ...meta };
    } catch { /* invalid seed */ }
  }
  writeManifest(workspace, { format: 1, builtins });
}

/** Explicitly install or update one package seed into a test workspace's installed set. */
export function installLane(workspace: string, factory: string, name: string) {
  const meta = storeLane(workspace, factory, name);
  const manifest = readManifest(workspace);
  manifest.builtins[name] = { state: 'installed', ...meta };
  writeManifest(workspace, manifest);
}
