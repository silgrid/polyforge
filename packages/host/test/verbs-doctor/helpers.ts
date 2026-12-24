// helpers.ts — the doctor tests' fixtures (Go:
// internal/polyforge/cli helpers_test.go runPf/newFakeDaemon/cellFront/
// newFakeAihub and verbs_doctor_test.go doctorStatus/doctorFind/
// doctorServerConfig/liveDaemonSocket). The doctor runs in-process (the
// kernel's run with process.env swapped for the run, as Go's runPf swaps
// its env); a fake station answers GET /status (per X-PF-Profile) and
// relays /aihub/<path> to a fake hub handler, on a real unix socket.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { HubHandler } from '../../../../conformance/doctor-station.mts';
export { fakeStation, type HubHandler, type Seen, type Station, type StationOptions } from '../../../../conformance/doctor-station.mts';
import { tmpdir } from 'node:os';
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
    ...(opts.workflowsDir ? laneDirs(opts.workflowsDir) : {}),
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
project.dproj = { hub = "default" }
[workspace."${wsA}"]
name = "wsa"
project.aproj = { hub = "alpha" }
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

/** Where a fake host with these built-in lanes keeps its custom ones. */
export const customLanes = (root: string) => join(root, '_custom');
/** The lane directories as the station's GET /status names them. */
export const laneDirs = (root: string) => ({ workflows_dir: root, custom_workflows_dir: customLanes(root) });
