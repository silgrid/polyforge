import { healthChecks, type HealthCheck } from '@polyforge/contract';
import { health } from '../../health.ts';
import { statSync } from 'node:fs';
import type { AihubClient } from '@polyforge/hub';
import {
  configFile, defaultConfigPath, DefaultProfile, resolveHost, resolvePath, validateWorkspaceRoot, workspacePlan,
  type ConfigDocument, type Plan,
} from '@polyforge/settings';
import { cli, decode, ERROR_CODES, jsonOf } from '@polyforge/contract/host';
import { asPfError, diagnosticString, errorText } from '@polyforge/kernel';
import { capsuleRetentionCheck } from './gitdirs.ts';
import { commandPathCheck } from './commandpath.ts';
import { diskCheck } from './disk.ts';
import { envDeclsCheck } from './envs.ts';
import { repoChecksCheck } from './repochecks.ts';
import { gitIdentityCheck } from './gitident.ts';
import { auditToolsCheck, buildCheck, devNullCheck } from './host.ts';
import { hostRequiresCheck } from './hostrequires.ts';
import { lightFallbacksCheck } from './lightfallbacks.ts';
import { rebuildablesCheck } from './rebuildables.ts';
import { repoClonesCheck } from './repos.ts';
import {
  passOrFail, row, startStation,
  type DoctorCellHarnesses, type DoctorCheck, type DoctorSection, type Row,
} from './report.ts';
import { seams } from './seams.ts';
import { scratchCheck, workspaceLayoutCheck } from './workspace.ts';
import { projectSettingsCheck } from './project-settings.ts';
import { lanesAvailableCheck, workflowLanesCheck } from './lanes.ts';

const configName = healthChecks.doctor[0]!.name;

/** `factory`: the host package's built-in workflows; `custom`: the host's own. */
export type LaneRoots = { factory: string; custom: string };

export interface DoctorPorts {
  env: Env;
  configPath: string;
  extensionsPointer: string;
  proxy(socket: string, profile: string, timeoutMs: number): AihubClient;
  status(socket: string, profile: string, timeoutMs: number, harnesses: boolean): Promise<Uint8Array>;
  /** With its header or its contract errors. */
  laneInspect(roots: LaneRoots): Promise<readonly { name: string; builtin?: boolean; sameNameAsBuiltin?: boolean; errors: string[] }[]>;
  /** Of every lane that loads. */
  laneHeaders(roots: LaneRoots): Promise<import('@polyforge/contract').LaneHeader[]>;
  /** For queued work items on a lane this host does not have: the WFC-123 text (null = none). */
  laneMissingText(roots: LaneRoots, items: readonly Partial<cli.WIView>[]): Promise<string | null>;
  /** A row that does not decode is a loud failure. */
  workItems(source: string): cli.WIView[];
}

export type Env = Readonly<Record<string, string | undefined>>;

/** A zero value when the station does not answer. */
export interface Status {
  machine_id: string;
  /** null: the station reports no workflow directories */
  lane_roots: LaneRoots | null;
  step_path: string;
  jobs: { work_item_id: string }[];
  reload: cli.ReloadStatus | null;
  harnesses: Record<string, cli.HarnessStatus> | null;
  execution_disabled: string;
}

export const zeroStatus = (): Status => ({ machine_id: '', lane_roots: null, step_path: '', jobs: [], reload: null, harnesses: null, execution_disabled: '' });

/** The default hub is labelled "default" but sends no X-PF-Profile header. */
export interface DoctorRun {
  cell: string;
  profile: string;
  hubPath: string;
  cfg: { mapping: Plan; daemonSocket: string; document: ConfigDocument };
  /** `present`: mapped workspaces that exist as directories; `missing`: the ones that do not */
  present: string[];
  missing: string[];
  prune: boolean;
  pruneRepos: boolean;
  pruneCapsules: boolean;
  pruneRebuildables: boolean;
  reachOK: boolean;
  sockOK: boolean;
  reachMsg: string;
  sockMsg: string;
  noProjects: boolean;
  status: Status;
  /** set by the aihub projects row */
  auth: DoctorCheck;
  /**
   * per mapped workspace directory (symlinks resolved): every project some Cell maps there; null = not judged per Cell
   */
  dirs: Map<string, string[]> | null;
  /** per directory: the first Cell in report order that maps it */
  firstCell: Map<string, string> | null;
  env: Env;
  ports: DoctorPorts;
}

import { capsuleProject } from './gitdirs.ts';
export { capsuleProject };

/** project "" = unattributed. A capsule no Cell's mapping claims counts for the first Cell that maps the directory. */
export function ownsCapsule(r: DoctorRun, ws: string, project: string): boolean {
  if (r.dirs === null) return true;
  if (project !== '' && (r.cfg.mapping.projectsOf(ws) ?? []).includes(project)) return true;
  const dir = resolvePath(ws);
  if (project !== '' && (r.dirs.get(dir) ?? []).includes(project)) return false; // another Cell's project there
  const first = r.firstCell?.get(dir) ?? '';
  return first === '' || first === r.cell;
}

export type RowFn = (r: DoctorRun) => Row | Promise<Row>;

/** A directory several Cells map is judged once, in the first Cell of the report that maps it. */
export function onceRow(run: RowFn): RowFn {
  return async (r) => {
    if (r.firstCell === null) return run(r);
    const own: string[] = [];
    const elsewhere: string[] = [];
    for (const ws of r.present) {
      const first = r.firstCell.get(resolvePath(ws)) ?? '';
      if (first !== '' && first !== r.cell) {
        elsewhere.push(`${ws} (Cell ${first})`);
        continue;
      }
      own.push(ws);
    }
    if (elsewhere.length === 0) return run(r);
    const note = "a workspace several Cells map is judged once, in the first Cell's rows: " + elsewhere.join(', ');
    if (own.length === 0) return ['skip', 'not run here: ' + note];
    const [st, detail, items] = await run({ ...r, present: own });
    return items ? [st, detail + '; ' + note, items] : [st, detail + '; ' + note];
  };
}

type CheckSpec = HealthCheck & { run: RowFn };

const homeDir = (r: DoctorRun): string => r.env.HOME ?? '';
const nowOf = (): Date => seams.now();

/** In report order. */
export const doctorChecks: readonly CheckSpec[] = health.register(healthChecks.doctor.slice(1), {
  'workspace mapping': mappingCheck,
  'workspace dirs': (r) => {
    if (r.missing.length > 0) {
      return ['fail', 'mapped workspace directory missing or not a directory: ' + r.missing.join(', ') + ' — create it (the daemon never does) or fix the [workspace] key'];
    }
    return ['pass', `all ${r.present.length} mapped workspace(s) exist as directories`];
  },
  'workspace layout': onceRow((r) => row(workspaceLayoutCheck(r.present))),
  'workspace scratch': onceRow((r) => row(scratchCheck(r.present, nowOf(), r.prune))),
  'capsule retention': (r) => capsuleRetentionCheck(r, seams.hubDataDir(homeDir(r), r.cell), nowOf()),
  'rebuildable artifacts': (r) => rebuildablesCheck(r, seams.hubDataDir(homeDir(r), r.cell)),
  'disk watermark': onceRow((r) => row(diskCheck(r.present))),
  'workspace repo clones': onceRow(repoClonesCheck),
  'light verification fallbacks': lightFallbacksCheck,
  'pf build': () => row(buildCheck()),
  'null device': () => row(devNullCheck(seams.devNull)),
  'audit tools': (r) => row(auditToolsCheck(seams.lookPath(r.env))),
  'host prerequisites': onceRow(hostRequiresCheck),
  'environment declarations': onceRow(envDeclsCheck),
  'repository checks': onceRow(repoChecksCheck),
  'git identity': gitIdentityCheck,
  'server reach': (r) => {
    if (!r.sockOK) return ['skip', 'not run: ' + r.reachMsg];
    return [passOrFail(r.reachOK), r.reachMsg];
  },
  'daemon socket': (r) => [passOrFail(r.sockOK), r.sockMsg],
  'config reload': reloadCheck,
  'daemon command path': commandPathCheck,
  'workspace yaml': projectSettingsCheck,
  'workflow lanes': workflowLanesCheck,
  'lanes available': lanesAvailableCheck,
  'aihub projects': projectsCheck,
  'auth': (r) => row(r.auth),
});

/** A pending restart or flag override does not prevent a claim. */
export function reloadCheck(r: DoctorRun): Row {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer'];
  const rel = r.status.reload;
  if (rel === null) return ['skip', 'not run: the running daemon reports no reload state (an older daemon?)'];
  const parts: string[] = [];
  if ((rel.pending ?? []).length > 0) parts.push('pending restart: ' + rel.pending!.join(', '));
  if ((rel.overridden ?? []).length > 0) parts.push('overridden by flag: ' + rel.overridden!.join(', '));
  if (parts.length === 0) return ['pass', 'no restart-only key is pending'];
  return ['warn', parts.join('; ') + ' — apply a pending change by restarting the station'];
}

/** A Cell without a mapping only warns: its reads are served, it executes no work item. */
export function mappingCheck(r: DoctorRun): Row {
  if (r.cfg.mapping.isEmpty()) {
    if (r.noProjects) return ['pass', 'no project on the AIHub yet'];
    return [
      'warn',
      'unbound: no [workspace] mapping in this Cell — its reads are served, it executes no work item (its execution plane is closed); bind a project in Settings › Workspaces to open it',
    ];
  }
  try {
    for (const ws of r.cfg.mapping.workspaces()) validateWorkspaceRoot(ws);
  } catch (e) {
    return ['fail', (e as Error).message + '; ' + r.ports.extensionsPointer];
  }
  return ['pass', `${r.cfg.mapping.workspaces().length} workspace(s) mapping ${r.cfg.mapping.projects().length} project(s)`];
}

export function proxyClient(r: DoctorRun, timeoutMs = 120_000): AihubClient {
  return r.ports.proxy(r.cfg.daemonSocket, r.profile, timeoutMs);
}

/** Also judges auth from the same reads into r.auth: a 401/403 fails it, any successful read proves it. */
export async function projectsCheck(r: DoctorRun): Promise<Row> {
  const client = proxyClient(r);
  const fails: string[] = [];
  let denied = false;
  let proven = false;
  for (const project of r.cfg.mapping.projects()) {
    const ws = r.cfg.mapping.workspaceFor(project);
    try {
      await client.queue(project);
      proven = true;
      continue;
    } catch (err) {
      const ae = asPfError(err);
      if (ae !== null) {
        const st = ae.httpStatus;
        if (st === 401 || st === 403) {
          denied = true;
        } else if (st === 404) {
          fails.push(`project ${diagnosticString(project)} (workspace ${ws}) is unknown to aihub, or this api key's user is not a member of it: ${ae.message}`);
          continue;
        }
      }
      fails.push(`project ${diagnosticString(project)} (workspace ${ws}): ${errorText(err)}`);
    }
  }
  if (denied) {
    r.auth = { name: '', status: 'fail', detail: 'aihub rejected the credential with a 401/403 answer — fix the api key (config api_key in ' + r.hubPath + ')' };
  } else if (proven) {
    r.auth = { name: '', status: 'pass', detail: "the api key got past aihub's auth boundary (the project read answered)" };
  } else {
    r.auth = { name: '', status: 'skip', detail: 'not proven: the aihub project read failed for another reason' };
  }
  if (fails.length > 0) return ['fail', fails.join('; ')];
  return ['pass', `all ${r.cfg.mapping.projects().length} mapped project(s) are known to aihub`];
}

/**
 * Through the station's data proxy: the CLI never dials a Hub itself. With the station down the rows that need the Hub
 * are skipped, never failed.
 */
export async function probeServerReach(r: DoctorRun): Promise<[boolean, string]> {
  const name = r.profile === '' ? DefaultProfile : r.profile;
  if (!r.sockOK) return [false, `the daemon does not answer — the Hub-dependent checks go through it (${startStation})`];
  try {
    const list = jsonOf(await proxyClient(r, 5_000).listProjects(false)) as { items?: unknown[] } | undefined;
    r.noProjects = list?.items?.length === 0;
    return [true, `the ${name} Cell's aihub answered through the daemon`];
  } catch (err) {
    const ae = asPfError(err);
    if (ae !== null && ae.code !== ERROR_CODES.ErrDaemonHubUnavailable && ae.code !== ERROR_CODES.ErrDaemonGone) {
      return [true, `the ${name} Cell's aihub answered through the daemon (${ae.code})`];
    }
    return [false, `the ${name} Cell's aihub is unreachable through the daemon: ${errorText(err)}`];
  }
}

/** An answer that does not decode reads as nothing. */
export function parseStatus(raw: Uint8Array): Status {
  try {
    const st = decode(cli.StatusResponse, Buffer.from(raw).toString('utf8'));
    const { workflows_dir: factory, custom_workflows_dir: custom } = st;
    return {
      machine_id: st.machine_id, lane_roots: factory && custom ? { factory, custom } : null, step_path: st.step_path ?? '',
      jobs: st.jobs?.map(j => ({ work_item_id: j.work_item_id })) ?? [], reload: st.reload ?? null,
      harnesses: st.harnesses ?? null, execution_disabled: st.execution_disabled ?? '',
    };
  } catch {
    return zeroStatus();
  }
}

/** profile "" = no X-PF-Profile. */
async function stationStatus(sock: string, profile: string, ports: DoctorPorts, timeoutMs: number, harnesses: boolean): Promise<Status> {
  return parseStatus(await ports.status(sock, profile, timeoutMs, harnesses));
}

/** The status is zero when it is unreachable. */
export async function probeDaemonSocket(sock: string, ports: DoctorPorts): Promise<[boolean, string, Status]> {
  try {
    const st = await stationStatus(sock, '', ports, 5_000, false);
    return [true, `daemon socket ${sock} answers (daemon ${st.machine_id})`, st];
  } catch (err) {
    return [false, `daemon socket ${sock} does not answer GET /status: ${errorText(err)} — the daemon is not running: ${startStation}`, zeroStatus()];
  }
}

/** X-PF-Profile routes it. */
export async function probeCellStatus(sock: string, profile: string, ports: DoctorPorts): Promise<[boolean, string, Status]> {
  try {
    const st = await stationStatus(sock, profile, ports, 5_000, false);
    return [true, `the daemon answers for the Cell ${profile} (daemon ${st.machine_id})`, st];
  } catch (err) {
    return [false, `the daemon does not answer for the Cell ${profile} (its section exists but the Host has not loaded it, or the daemon is down): ${errorText(err)}`, zeroStatus()];
  }
}

/** Or its probe error. */
export async function cellHarnessFacts(sock: string, profile: string, ports: DoctorPorts): Promise<DoctorCellHarnesses> {
  try {
    const st = await stationStatus(sock, profile, ports, 15_000, true);
    const out: DoctorCellHarnesses = {};
    if (st.harnesses !== null) out.harnesses = st.harnesses;
    if (st.execution_disabled !== '') out.execution_disabled = st.execution_disabled;
    return out;
  } catch (err) {
    return { probe_error: errorText(err) };
  }
}

function splitPresent(m: Plan): { present: string[]; missing: string[] } {
  const present: string[] = [];
  const missing: string[] = [];
  for (const ws of m.workspaces()) {
    let dir = false;
    try {
      dir = statSync(ws).isDirectory();
    } catch {
      dir = false;
    }
    (dir ? present : missing).push(ws);
  }
  return { present, missing };
}

/** `cell` only for a Cell-level row. */
export function checkOf(name: string, cell: string | undefined, [status, detail, items]: Row): DoctorCheck {
  const c: DoctorCheck = { name, status, detail };
  if (cell !== undefined) c.cell = cell;
  if (items && items.length > 0) c.items = items;
  return c;
}

export interface PruneFlags {
  scratch: boolean;
  repos: boolean;
  capsules: boolean;
  rebuildables: boolean;
}

/**
 * The report and all probes use one public snapshot, including the socket shared by every hub. With `page` only the
 * checks the health page shows (the titled ones) run, and it gets each as it ends.
 */
export async function runDoctorChecks(ports: DoctorPorts, prune: PruneFlags, page?: (check: DoctorCheck) => void): Promise<{ checks: DoctorCheck[]; sections: DoctorSection[]; cells: Record<string, DoctorCellHarnesses> | null }> {
  const { env, configPath } = ports;
  const path = configPath || defaultConfigPath(env);
  const checks: DoctorCheck[] = [];
  const sections: DoctorSection[] = [];
  const dirs = new Map<string, string[]>();
  const firstCell = new Map<string, string>();
  const runs: DoctorRun[] = [];
  const ladder = page ? doctorChecks.filter(d => d.title) : doctorChecks;
  const add = (rows: DoctorCheck[], check: DoctorCheck) => {
    rows.push(check);
    page?.(check);
  };
  try {
    const document = configFile(path).read();
    const daemonSocket = env.PF_DAEMON_SOCKET || resolveHost(document.host, env).socket;
    const named = Object.keys(document.hub).filter(name => name !== DefaultProfile).sort();
    for (const cell of [DefaultProfile, ...named]) {
      const mapping = workspacePlan(document, cell);
      for (const ws of mapping.workspaces()) {
        const dir = resolvePath(ws);
        if (!firstCell.has(dir)) firstCell.set(dir, cell);
        dirs.set(dir, [...(dirs.get(dir) ?? []), ...(mapping.projectsOf(ws) ?? [])]);
      }
      runs.push({
        cell, profile: cell === DefaultProfile ? '' : cell, hubPath: path,
        cfg: { mapping, daemonSocket, document }, ...splitPresent(mapping),
        prune: prune.scratch, pruneRepos: prune.repos, pruneCapsules: prune.capsules, pruneRebuildables: prune.rebuildables,
        reachOK: false, sockOK: false, reachMsg: '', sockMsg: '', noProjects: false, status: zeroStatus(),
        auth: { name: '', status: '', detail: '' }, dirs, firstCell, env, ports,
      });
    }
  } catch (err) {
    add(checks, { name: configName, status: 'fail', detail: `${errorText(err)} — ${ports.extensionsPointer}` });
    for (const d of ladder) add(checks, { name: d.name, status: 'skip', detail: 'config-dependent check not run: the config could not be loaded' });
    return { checks, sections, cells: null };
  }
  for (const r of runs) {
    const { profile, cell, cfg } = r;
    const rows: DoctorCheck[] = profile ? [] : checks;
    if (profile) sections.push({ profile, path, checks: rows });
    add(rows, { name: configName, cell, status: 'pass', detail: `loaded from ${path}` });
    [r.sockOK, r.sockMsg, r.status] = profile
      ? await probeCellStatus(cfg.daemonSocket, profile, ports)
      : await probeDaemonSocket(cfg.daemonSocket, ports);
    [r.reachOK, r.reachMsg] = await probeServerReach(r);
    if (profile && !r.sockOK) r.reachMsg = r.sockMsg;
    for (const d of ladder) {
      if (profile && d.scope !== 'cell') continue;
      add(rows, checkOf(d.name, d.scope === 'cell' ? cell : undefined, await health.run(d, r)));
    }
  }
  const cells: Record<string, DoctorCellHarnesses> = {};
  for (const r of runs) cells[r.cell] = await cellHarnessFacts(r.cfg.daemonSocket, r.profile, ports);
  return { checks, sections, cells };
}
