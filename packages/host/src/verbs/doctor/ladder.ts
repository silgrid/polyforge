// ladder.ts — `pf doctor`'s check ladder (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli/verbs_doctor.go doctorRun, doctorChecks,
// runDoctorChecks, mappingCheck, projectsCheck, the probes and reloadCheck;
// dirProjects is src/shared/mapping.ts).
//
// Every health dimension is one rung: the config and the workspace mapping
// (dirs, layout, scratch, the capsules, disk, the .repo clones, memory
// policy, the environment declarations, the .polyforge.yaml a claim would load), the Host probes (build,
// python3, null device, audit tools), the station HOME's git identity, connectivity (server reach, daemon
// socket, auth, aihub projects) and the station's own facts (config reload,
// command path, host prerequisites, workflow lanes). A rung whose
// prerequisite is missing — an unloadable config, an absent mapping, an
// unreachable aihub — is a skip, never a faked pass. The default Cell's
// section is the full report; each named Cell answers its Cell-level rows
// under its own header, every station read carrying its X-PF-Profile.
//
// Not ported (dev.29 cut-list): retired env / daemon env (D7), model health
// (Y1), harness diagram / concise guidance (Y3), prerequisites, daemon
// supervision and the install-layout / display / chat-state rows
// (plan-arch's bare-metal rows, doctor_layout.go, doctor_display.go,
// doctor_chat_leftovers.go), and harness claude (owner 12-04: merged into
// the workstation's harness list, M4).

import { statSync } from 'node:fs';
import { AihubClient, DefaultProfile, resolvePath } from '@polyforge/hub';
import { defaultConfigPath, HostSet, loadConfig, RetiredModelSourceReason, validateMappingForDaemon, type Config } from '../../../../settings/src/index.ts';
import type { Plan } from '../../../../workspace/src/index.ts';
import { dirProjects } from '../../../../../apps/pf/src/shared/mapping.ts';
import { cli, decode, ERROR_CODES, type GoType } from '../../../../contract/index.ts';
import { asPfError, errorText } from '@polyforge/kernel';
import { extensionsPointer } from '../../../../../apps/pf/src/kernel/command.ts';
import type { CliContext } from '../../../../../apps/pf/src/kernel/context.ts';
import { stationToken } from '../../../../../apps/pf/src/kernel/stepctx.ts';
import { goQuote } from '@polyforge/pf-core/gostd';
import { callEngine, proxyBase, udsHubTransport, udsTransport } from '../../../../../apps/pf/src/transport/index.ts';
import { capsuleRetentionCheck } from './gitdirs.ts';
import { commandPathCheck } from './commandpath.ts';
import { diskCheck } from './disk.ts';
import { envDeclsCheck } from './envs.ts';
import { gitIdentityCheck } from './gitident.ts';
import { auditToolsCheck, buildCheck, devNullCheck, pythonCheck } from './host.ts';
import { hostRequiresCheck } from './hostrequires.ts';
import { lanesAvailableCheck, workflowLanesCheck } from './lanes.ts';
import { lightFallbacksCheck } from './lightfallbacks.ts';
import { rebuildablesCheck } from './rebuildables.ts';
import { repoClonesCheck } from './repos.ts';
import {
  docChAuditTools, docChAuth, docChBuild, docChCapsuleRetention, docChCommandPath, docChConfig, docChDevNull, docChDirs, docChDisk, docChEnvs, docChGitIdentity, docChHostRequires,
  docChLanes, docChLanesAvailable, docChLayout, docChLightFallbacks, docChMapping, docChMemPolicy, docChProjects, docChPython, docChRebuildables, docChReload,
  docChRepoClones, docChScratch, docChServer, docChSocket, docChYaml, passOrFail, row, startStation,
  type DoctorCellHarnesses, type DoctorCheck, type DoctorSection, type Row,
} from './report.ts';
import { seams } from './seams.ts';
import { memoryPolicyCheck, scratchCheck, workspaceLayoutCheck } from './workspace.ts';
import { workspaceYamlCheck } from './yaml.ts';

/** The env a run reads (the invocation's). */
export type Env = Readonly<Record<string, string | undefined>>;

/** The station's GET /status facts the rows read (a zero value when it does not answer). */
export interface Status {
  machine_id: string;
  workflows_dir: string;
  step_path: string;
  jobs: { work_item_id: string }[];
  reload: cli.ReloadStatus | null;
  harnesses: Record<string, cli.HarnessStatus> | null;
  execution_disabled: string;
}

export const zeroStatus = (): Status => ({ machine_id: '', workflows_dir: '', step_path: '', jobs: [], reload: null, harnesses: null, execution_disabled: '' });

/**
 * What one Cell's run loaded and probed once; the rows read it. cell is the
 * row label ("default" or the named profile); profile the X-PF-Profile of
 * this Cell's station reads ("" for the default Cell); cellPath the file
 * its keys live in.
 */
export interface DoctorRun {
  cell: string;
  profile: string;
  hubPath: string;
  cfg: Config;
  /** mapped workspaces that exist as directories / do not */
  present: string[];
  missing: string[];
  prune: boolean;
  pruneCapsules: boolean;
  pruneRebuildables: boolean;
  reachOK: boolean;
  sockOK: boolean;
  reachMsg: string;
  sockMsg: string;
  status: Status;
  /** set by the aihub projects row */
  auth: DoctorCheck;
  /** per mapped workspace directory (symlinks resolved): every project some Cell maps there (null = not judged per Cell) */
  dirs: Map<string, string[]> | null;
  /** per directory: the first Cell in report order mapping it */
  firstCell: Map<string, string> | null;
  env: Env;
  /** the station token the invocation carries ("" = the user face) */
  token: string;
}

/** The project a capsule's capsule.json or <project>-<seq> name names (capsuleProject lives in gitdirs.ts). */
import { capsuleProject } from './gitdirs.ts';
export { capsuleProject };

/**
 * Go ownsCapsule: whether this Cell's capsule rows count a capsule of
 * project ("" = unattributed) in the workspace ws.
 */
export function ownsCapsule(r: DoctorRun, ws: string, project: string): boolean {
  if (r.dirs === null) return true;
  if (project !== '' && (r.cfg.mapping.projectsOf(ws) ?? []).includes(project)) return true;
  const dir = resolvePath(ws);
  if (project !== '' && (r.dirs.get(dir) ?? []).includes(project)) return false; // another Cell's project there
  const first = r.firstCell?.get(dir) ?? '';
  return first === '' || first === r.cell;
}

/** A rung's body. */
export type RowFn = (r: DoctorRun) => Row | Promise<Row>;

/**
 * Go onceRow: a directory-level row over the present workspaces this Cell
 * judges; a directory several Cells map is judged once, in the first Cell
 * of the report mapping it.
 */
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

/** Go yamlKeyDirs: the directory→projects union the yaml row judges project keys against, limited to the directories this Cell judges first. */
export function yamlKeyDirs(r: DoctorRun): Map<string, string[]> | null {
  if (r.dirs === null) return null;
  const out = new Map<string, string[]>();
  for (const [dir, ps] of r.dirs) if (r.firstCell?.get(dir) === r.cell) out.set(dir, ps);
  return out;
}

/** A rung's prerequisite beyond a loadable config. */
const needConfig = 0;
const needMapping = 1; // a non-empty [workspace] mapping
const needAihub = 2; // a reachable aihub, then a mapping
/** host: once per machine; cell: once per Cell */
type Scope = 'host' | 'cell';

interface CheckSpec {
  name: string;
  scope: Scope;
  need: number;
  run: RowFn;
}

const homeDir = (r: DoctorRun): string => r.env.HOME ?? '';
const nowOf = (): Date => seams.now();

/** The check ladder in report order. */
export const doctorChecks: readonly CheckSpec[] = [
  { name: docChMapping, scope: 'cell', need: needConfig, run: mappingCheck },
  {
    name: docChDirs,
    scope: 'cell',
    need: needMapping,
    run: (r) => {
      if (r.missing.length > 0) {
        return ['fail', 'mapped workspace directory missing or not a directory: ' + r.missing.join(', ') + ' — create it (the daemon never does) or fix the [workspace] key'];
      }
      return ['pass', `all ${r.present.length} mapped workspace(s) exist as directories`];
    },
  },
  { name: docChLayout, scope: 'cell', need: needMapping, run: onceRow((r) => row(workspaceLayoutCheck(r.present))) },
  { name: docChScratch, scope: 'cell', need: needMapping, run: onceRow((r) => row(scratchCheck(r.present, nowOf(), r.prune))) },
  { name: docChCapsuleRetention, scope: 'cell', need: needConfig, run: (r) => capsuleRetentionCheck(r, seams.hubDataDir(homeDir(r), r.cell), nowOf()) },
  { name: docChRebuildables, scope: 'cell', need: needConfig, run: (r) => rebuildablesCheck(r, seams.hubDataDir(homeDir(r), r.cell)) },
  { name: docChDisk, scope: 'cell', need: needMapping, run: onceRow((r) => row(diskCheck(r.present))) },
  { name: docChRepoClones, scope: 'cell', need: needMapping, run: onceRow(repoClonesCheck) },
  { name: docChLightFallbacks, scope: 'cell', need: needMapping, run: lightFallbacksCheck },
  { name: docChMemPolicy, scope: 'cell', need: needMapping, run: (r) => row(memoryPolicyCheck(r.cfg, r.present)) },
  { name: docChBuild, scope: 'host', need: needConfig, run: () => row(buildCheck()) },
  { name: docChPython, scope: 'host', need: needConfig, run: async (r) => row(await pythonCheck(r.cfg.daemon.python, seams.lookPath(r.env), seams.probePython(r.env))) },
  { name: docChDevNull, scope: 'host', need: needConfig, run: () => row(devNullCheck(seams.devNull)) },
  { name: docChAuditTools, scope: 'host', need: needConfig, run: (r) => row(auditToolsCheck(seams.lookPath(r.env))) },
  { name: docChHostRequires, scope: 'cell', need: needMapping, run: onceRow(hostRequiresCheck) },
  { name: docChEnvs, scope: 'cell', need: needMapping, run: onceRow(envDeclsCheck) },
  { name: docChGitIdentity, scope: 'host', need: needConfig, run: gitIdentityCheck },
  {
    name: docChServer,
    scope: 'cell',
    need: needConfig,
    run: (r) => {
      if (!r.sockOK) return ['skip', 'not run: ' + r.reachMsg];
      return [passOrFail(r.reachOK), r.reachMsg];
    },
  },
  { name: docChSocket, scope: 'host', need: needConfig, run: (r) => [passOrFail(r.sockOK), r.sockMsg] },
  { name: docChReload, scope: 'cell', need: needConfig, run: reloadCheck },
  { name: docChCommandPath, scope: 'cell', need: needConfig, run: commandPathCheck },
  {
    name: docChYaml, scope: 'cell', need: needMapping,
    run: (r) => workspaceYamlCheck(r.cfg.mapping, yamlKeyDirs(r), r.cfg.stepTiers, r.status.workflows_dir, r.sockOK),
  },
  { name: docChLanes, scope: 'cell', need: needMapping, run: workflowLanesCheck },
  { name: docChLanesAvailable, scope: 'cell', need: needMapping, run: lanesAvailableCheck },
  { name: docChProjects, scope: 'cell', need: needAihub, run: projectsCheck },
  { name: docChAuth, scope: 'cell', need: needAihub, run: (r) => row(r.auth) },
];

/**
 * Go reloadCheck: the warn-only cli.toml hot-reload row — a restart-only key
 * a reload left pending, and flag-overridden keys. It never fails.
 */
export function reloadCheck(r: DoctorRun): Row {
  if (!r.sockOK) return ['skip', 'not run: the daemon does not answer'];
  const rel = r.status.reload;
  if (rel === null) return ['skip', 'not run: the running daemon reports no reload state (an older daemon?)'];
  const parts: string[] = [];
  if ((rel.pending ?? []).length > 0) parts.push('pending restart: ' + rel.pending!.join(', '));
  if ((rel.overridden ?? []).length > 0) parts.push('overridden by flag: ' + rel.overridden!.join(', '));
  if (parts.length === 0) return ['pass', 'no restart-only key is pending'];
  return ['warn', parts.join('; ') + ' — apply a pending change by restarting the station (the host\'s service manager runs it)'];
}

/**
 * Go mappingCheck: the SHARED mapping/workspace validator. A Cell without a
 * mapping is unbound (polyforge#286) and warns — its reads are served, it
 * executes no work item.
 */
export function mappingCheck(r: DoctorRun): Row {
  if (r.cfg.mapping.isEmpty()) {
    return [
      'warn',
      "unbound: no [workspace] mapping in this Cell — its reads are served, it executes no work item (its execution plane is closed); bind one with `pf config set '[workspace.\"<path>\"]' projects=...` to open it",
    ];
  }
  try {
    validateMappingForDaemon(r.cfg);
  } catch (e) {
    return ['fail', (e as Error).message + '; ' + extensionsPointer];
  }
  return ['pass', `${r.cfg.mapping.workspaces().length} workspace(s) mapping ${r.cfg.mapping.projects().length} project(s)`];
}

/** The /aihub proxy client of one Cell (Go newProxyClient(sock, profile)); timeoutMs bounds it (Go: 120 s, the reach probe 5 s). */
export function proxyClient(r: DoctorRun, timeoutMs = 120_000): AihubClient {
  return new AihubClient(proxyBase, '', {
    header: r.profile !== '' ? { 'X-PF-Profile': r.profile } : undefined,
    timeoutMs,
    transport: udsHubTransport({ socket: r.cfg.daemonSocket, token: r.token }),
  });
}

/**
 * Go projectsCheck: every mapped project's ready queue from aihub (the
 * member-readable project read), judging auth from the same reads into
 * r.auth: a 401/403 fails it, any successful read proves it.
 */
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
          fails.push(`project ${goQuote(project)} (workspace ${ws}) is unknown to aihub, or this api key's user is not a member of it: ${ae.message}`);
          continue;
        }
      }
      fails.push(`project ${goQuote(project)} (workspace ${ws}): ${errorText(err)}`);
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
 * Go probeServerReach: the named Cell's AIHub through the station's data
 * proxy (the CLI never dials a Hub itself). With the station down the
 * Hub-dependent rows are skipped, never failed.
 */
export async function probeServerReach(r: DoctorRun): Promise<[boolean, string]> {
  const name = r.profile === '' ? DefaultProfile : r.profile;
  if (!r.sockOK) return [false, `the daemon does not answer — the Hub-dependent checks go through it (start the station: the host's service manager runs it)`];
  try {
    await proxyClient(r, 5_000).listProjects(false);
    return [true, `the ${name} Cell's aihub answered through the daemon`];
  } catch (err) {
    const ae = asPfError(err);
    if (ae !== null && ae.code !== ERROR_CODES.ErrDaemonHubUnavailable && ae.code !== ERROR_CODES.ErrDaemonGone) {
      return [true, `the ${name} Cell's aihub answered through the daemon (${ae.code})`];
    }
    return [false, `the ${name} Cell's aihub is unreachable through the daemon: ${errorText(err)}`];
  }
}

/** One field of a status document decoded the Go way: a field that does not decode stays zero (json.Unmarshal fills the others). */
function field<T>(doc: Record<string, unknown>, name: string, t: GoType<T>): T | undefined {
  if (!(name in doc)) return undefined;
  try {
    return decode(t, JSON.stringify(doc[name]));
  } catch {
    return undefined;
  }
}

/** The GET /status facts the doctor reads (Go: json.Unmarshal into StatusResponse, errors ignored). */
export function parseStatus(raw: Uint8Array): Status {
  const st = zeroStatus();
  let doc: unknown;
  try {
    doc = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    return st;
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return st;
  const d = doc as Record<string, unknown>;
  const fields = cli.StatusResponse.fields!();
  const typeOf = (n: string) => fields.find((f) => f.name === n)!.type;
  st.machine_id = (field(d, 'machine_id', typeOf('machine_id')) as string | undefined) ?? '';
  st.workflows_dir = (field(d, 'workflows_dir', typeOf('workflows_dir')) as string | undefined) ?? '';
  st.step_path = (field(d, 'step_path', typeOf('step_path')) as string | undefined) ?? '';
  st.execution_disabled = (field(d, 'execution_disabled', typeOf('execution_disabled')) as string | undefined) ?? '';
  const jobs = field(d, 'jobs', cli.StatusResponse.fields!().find((f) => f.name === 'jobs')!.type) as cli.StatusJob[] | null | undefined;
  st.jobs = (jobs ?? []).map((j) => ({ work_item_id: j.work_item_id ?? '' }));
  st.reload = (field(d, 'reload', typeOf('reload')) as cli.ReloadStatus | null | undefined) ?? null;
  st.harnesses = (field(d, 'harnesses', typeOf('harnesses')) as Record<string, cli.HarnessStatus> | null | undefined) ?? null;
  return st;
}

/** One GET /status (?harnesses=1) on the station socket, routed to profile ("" = no X-PF-Profile). */
async function stationStatus(sock: string, profile: string, token: string, timeoutMs: number, harnesses: boolean): Promise<Status> {
  const raw = await callEngine(udsTransport({ socket: sock, profile, token, timeoutMs }), 'GET', '/status', harnesses ? { query: 'harnesses=1' } : {});
  return parseStatus(raw);
}

/** Go probeDaemonSocket: GET /status on the station socket (5 s); the parsed status (zero when unreachable). */
export async function probeDaemonSocket(sock: string, token: string): Promise<[boolean, string, Status]> {
  try {
    const st = await stationStatus(sock, '', token, 5_000, false);
    return [true, `daemon socket ${sock} answers (daemon ${st.machine_id})`, st];
  } catch (err) {
    return [false, `daemon socket ${sock} does not answer GET /status: ${errorText(err)} — the daemon is not running: ${startStation}`, zeroStatus()];
  }
}

/** Go probeCellStatus: one named Cell's own GET /status (X-PF-Profile routes it, 5 s). */
export async function probeCellStatus(sock: string, profile: string, token: string): Promise<[boolean, string, Status]> {
  try {
    const st = await stationStatus(sock, profile, token, 5_000, false);
    return [true, `the daemon answers for the Cell ${profile} (daemon ${st.machine_id})`, st];
  } catch (err) {
    return [false, `the daemon does not answer for the Cell ${profile} (its file exists but the Host has not loaded it, or the daemon is down): ${errorText(err)}`, zeroStatus()];
  }
}

/** Go doctorCellHarnessFacts: one Cell's GET /status?harnesses=1 (15 s) — its harness facts and execution-disabled reason, or its probe error. */
export async function cellHarnessFacts(sock: string, profile: string, token: string): Promise<DoctorCellHarnesses> {
  try {
    const st = await stationStatus(sock, profile, token, 15_000, true);
    const out: DoctorCellHarnesses = {};
    if (st.harnesses !== null) out.harnesses = st.harnesses;
    if (st.execution_disabled !== '') out.execution_disabled = st.execution_disabled;
    return out;
  } catch (err) {
    return { probe_error: errorText(err) };
  }
}

/** The mapped workspaces that exist as directories, and the ones that do not. */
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

/** One rung over a run: the skip reasons of an unmet prerequisite, else the rung's own verdict. */
async function rung(d: CheckSpec, r: DoctorRun): Promise<Row> {
  if (d.need === needAihub && !r.reachOK) return ['skip', 'not run: ' + r.reachMsg];
  if (d.need >= needMapping && r.cfg.mapping.isEmpty()) return ['skip', 'not run: the mapping is absent'];
  return d.run(r);
}

/** One row of the report: its name, its Cell (a Cell-level row), its verdict and its items when it has any. */
export function checkOf(name: string, cell: string | undefined, [status, detail, items]: Row): DoctorCheck {
  const c: DoctorCheck = { name, status, detail };
  if (cell !== undefined) c.cell = cell;
  if (items && items.length > 0) c.items = items;
  return c;
}

/** The prune switches of one run. */
export interface PruneFlags {
  scratch: boolean;
  capsules: boolean;
  rebuildables: boolean;
}

/** The config row of a file that loaded: a warn when it still carries the retired [model] table, which nothing reads. */
export function configLoadedRow(path: string, c: Config): { status: string; detail: string } {
  if (c.retiredModelLine === 0) return { status: 'pass', detail: 'loaded from ' + path };
  return {
    status: 'warn',
    detail: `loaded from ${path}; line ${c.retiredModelLine}: ${RetiredModelSourceReason} — delete the [model] table (\`pf config unset model.source\` removes its row)`,
  };
}

/**
 * Go runDoctorChecks: the config row, the Host-level rows and the default
 * Cell's ladder, then each named Cell's section, then every Cell's
 * structured harness facts.
 */
export async function runDoctorChecks(cliCtx: CliContext, prune: PruneFlags): Promise<{ checks: DoctorCheck[]; sections: DoctorSection[]; cells: Record<string, DoctorCellHarnesses> | null }> {
  const env = cliCtx.env;
  const token = stationToken(env);
  const configFail = (err: unknown) => {
    const checks: DoctorCheck[] = [{ name: docChConfig, status: 'fail', detail: errorText(err) + ' — see the install docs for the migration steps' }];
    for (const d of doctorChecks) checks.push({ name: d.name, status: 'skip', detail: 'config-dependent check not run: the config could not be loaded' });
    return { checks, sections: [], cells: null };
  };
  let cfg: Config;
  try {
    cfg = loadConfig(cliCtx.configPath);
  } catch (err) {
    return configFail(err);
  }
  // the named Cells come from the disk set (no environment overlay); the
  // Host-level probes keep the env-overlaid config (PF_DAEMON_SOCKET)
  let set: HostSet;
  try {
    set = HostSet.load(cliCtx.configPath);
  } catch (err) {
    return configFail(err);
  }
  const where = cliCtx.configPath !== '' ? cliCtx.configPath : defaultConfigPath();
  const checks: DoctorCheck[] = [{ name: docChConfig, cell: DefaultProfile, ...configLoadedRow(where, cfg) }];
  const dirs = dirProjects(set);
  const firstCell = new Map<string, string>();
  const claimDirs = (profile: string, m: Plan) => {
    for (const ws of m.workspaces()) {
      const d = resolvePath(ws);
      if ((firstCell.get(d) ?? '') === '') firstCell.set(d, profile);
    }
  };
  claimDirs(DefaultProfile, cfg.mapping);
  for (const cc of set.hubs) if (cc.invalid === '' && cc.cfg !== null) claimDirs(cc.profile, cc.cfg.mapping);

  const base = (cell: string, profile: string, hubPath: string, c: Config): DoctorRun => ({
    cell, profile, hubPath, cfg: c, ...splitPresent(c.mapping),
    prune: prune.scratch, pruneCapsules: prune.capsules, pruneRebuildables: prune.rebuildables,
    reachOK: false, sockOK: false, reachMsg: '', sockMsg: '', status: zeroStatus(),
    auth: { name: '', status: '', detail: '' }, dirs, firstCell, env, token,
  });
  const r = base(DefaultProfile, '', where, cfg);
  [r.sockOK, r.sockMsg, r.status] = await probeDaemonSocket(cfg.daemonSocket, token);
  [r.reachOK, r.reachMsg] = await probeServerReach(r);
  for (const d of doctorChecks) checks.push(checkOf(d.name, d.scope === 'cell' ? r.cell : undefined, await rung(d, r)));

  // each named Cell: its config row, then its Cell-level rows; an invalid
  // Cell fails its config row and skips the rest
  const sections: DoctorSection[] = [];
  for (const cc of set.hubs) {
    const sec: DoctorSection = { profile: cc.profile, path: cc.path, checks: [] };
    const cfgRow = (status: string, detail: string): DoctorCheck => ({ name: docChConfig, cell: cc.profile, status, detail });
    if (cc.invalid !== '' || cc.cfg === null) {
      sec.checks.push(cfgRow('fail', cc.invalid + ' — see the install docs for the migration steps'));
      for (const d of doctorChecks) {
        if (d.scope !== 'cell') continue;
        sec.checks.push({ name: d.name, cell: cc.profile, status: 'skip', detail: "config-dependent check not run: the Cell's config could not be loaded" });
      }
      sections.push(sec);
      continue;
    }
    // every read of this Cell dials the socket the invocation resolved
    const rr = base(cc.profile, cc.profile, cc.path, { ...cc.cfg, daemonSocket: cfg.daemonSocket });
    [rr.sockOK, rr.sockMsg, rr.status] = await probeCellStatus(cfg.daemonSocket, cc.profile, token);
    [rr.reachOK, rr.reachMsg] = await probeServerReach(rr);
    // the Cell's own probe says why it does not answer
    if (!rr.sockOK) rr.reachMsg = rr.sockMsg;
    const loaded = configLoadedRow(cc.path, cc.cfg);
    sec.checks.push(cfgRow(loaded.status, loaded.detail));
    for (const d of doctorChecks) {
      if (d.scope !== 'cell') continue;
      sec.checks.push(checkOf(d.name, cc.profile, await rung(d, rr)));
    }
    sections.push(sec);
  }

  // every Cell's structured harnesses facts (85a2 AC2), probed the same way
  const cells: Record<string, DoctorCellHarnesses> = {};
  cells[DefaultProfile] = await cellHarnessFacts(cfg.daemonSocket, '', token);
  for (const cc of set.hubs) {
    cells[cc.profile] = cc.invalid !== '' || cc.cfg === null ? { probe_error: cc.invalid } : await cellHarnessFacts(cfg.daemonSocket, cc.profile, token);
  }
  return { checks, sections, cells };
}
