// Shared fixtures of the runtime/scene tests (polyforge#286 dev.29 D1f). Importing this first isolates the
// process: a scratch HOME whose global git config holds only the test identity, no system config, TMPDIR moved,
// the ambient PF_* station facts dropped, umask 022. Every remote is a local bare repo (a path or file://).
//
// Test code may run git synchronously (spawnSync); the code under test never does. The SceneHost here stands in
// for the runtime core (D1d): laneSet/readLane/checkBundle/bundleNotInstalled are ports of runtime.go's, the D1a
// claim-time writes are no-ops (the tests here judge only this module's files).

import type { TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, type api } from '@polyforge/pf-core/contract';
import { PfError, WrappedError, asPfError } from '@polyforge/pf-core/errors';
import { CodeLaneMissing, ContractVersion, LaneSet, SharedDir, WorkflowFile, type Lane } from '@polyforge/pf-core/workflow';
import { jobFromRecord, newRuntimeCore, type Config, type JobCore, type RuntimeCore } from '../../src/runtime/state/index.ts';
import type { SceneHost } from '../../src/runtime/scene/index.ts';
import type { runtime } from '../../src/seams/index.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

process.umask(0o022);
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-d1f-home-'));
const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-d1f-tmp-'));
{
  const realHome = process.env.HOME ?? os.homedir();
  const gitGlobal = path.join(isolatedHome, '.gitconfig');
  fs.writeFileSync(gitGlobal, '[user]\n\tname = pf-test\n\temail = pf-test@invalid\n[init]\n\tdefaultBranch = main\n', { mode: 0o600 });
  if (!process.env.GOCACHE) process.env.GOCACHE = path.join(process.env.XDG_CACHE_HOME || path.join(realHome, '.cache'), 'go-build');
  if (!process.env.GOPATH) process.env.GOPATH = path.join(realHome, 'go');
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: gitGlobal,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'pf-test',
    GIT_AUTHOR_EMAIL: 'pf-test@invalid',
    GIT_COMMITTER_NAME: 'pf-test',
    GIT_COMMITTER_EMAIL: 'pf-test@invalid',
    HOME: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    TMPDIR: isolatedTmp,
  });
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('PF_') || k === 'POLYFORGE_MACHINE_ID' || k === 'GOTMPDIR') delete process.env[k];
  }
  process.on('exit', () => {
    for (const d of [isolatedHome, isolatedTmp]) {
      spawnSync('chmod', ['-R', 'u+rwX', d]);
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
}

/** tempDir is t.TempDir: a fresh directory removed (read-only trees included) after the test. */
export function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-test-'));
  t.after(() => {
    spawnSync('chmod', ['-R', 'u+rwX', d]);
    fs.rmSync(d, { recursive: true, force: true });
  });
  return d;
}

/** git runs git synchronously (test side) and answers stdout; throws on failure. */
export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}${r.stdout}`);
  return r.stdout;
}

/** gitOK runs git and answers whether it exited 0. */
export function gitOK(cwd: string, ...args: string[]): boolean {
  return spawnSync('git', args, { cwd, encoding: 'utf8' }).status === 0;
}

/** write writes a file (parents created). */
export function write(p: string, body: string | Uint8Array, mode = 0o644): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.chmodSync(p, mode);
}

/** Workflow-test lane helpers (internal/common/workflow/workflowtest). */
export function laneHeader(name: string): string {
  return `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n`;
}
export function definition(id: string, ...vars: string[]): string {
  let s = `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`;
  for (const v of vars) s += `{{${v}}}\n`;
  return s;
}
/** writeLane writes lane name under root with one definition per listed step id. */
export function writeLane(root: string, name: string, steps: string[], extra = ''): string {
  const dir = path.join(root, name);
  write(path.join(dir, WorkflowFile), laneHeader(name) + 'steps:\n' + steps.map((s) => `  - { id: ${s} }\n`).join('') + extra);
  for (const s of steps) write(path.join(dir, 'steps', s + '.md'), definition(s));
  return dir;
}

// --- the runtime stand-ins ---

/** A WorkItem with Go's zero values plus fields. */
export function workItem(fields: Partial<api.WorkItem>): api.WorkItem {
  return {
    id: '', slug: '', seq: 0, project_id: '', project: '', goal: '', content: null, parent_id: null, status: '',
    priority: '', milestone: null, labels: null, attrs: null, reporter: '', assignee: null, waiting_on: null,
    bundle_name: null, source: 'human', created_at: '', updated_at: '', closed_at: null, ...fields,
  };
}

/** FakeHub: getWorkItem/listChildren from tables; the other runtime.Aihub methods refuse. */
export class FakeHub implements runtime.Aihub {
  items = new Map<string, api.WorkItem>();
  children = new Map<string, api.WorkItem[]>();
  getErr: Error | null = null;
  childrenErr: Error | null = null;
  getCalls = 0;
  async sessionClaim(): Promise<api.SessionClaimResponse> {
    throw new Error('fake hub: sessionClaim');
  }
  async sessionAttach(): Promise<api.SessionClaimResponse> {
    throw new Error('fake hub: sessionAttach');
  }
  async sessionVerify(): Promise<api.SessionVerifyResponse> {
    throw new Error('fake hub: sessionVerify');
  }
  async sessionEnd(): Promise<void> {
    throw new Error('fake hub: sessionEnd');
  }
  async getWorkItem(id: string): Promise<api.WorkItem> {
    this.getCalls++;
    if (this.getErr) throw this.getErr;
    const it = this.items.get(id);
    if (!it) throw new PfError('CORE-404', `work item ${id} not found`);
    return it;
  }
  async listChildren(parentID: string): Promise<api.WorkItem[] | null> {
    if (this.childrenErr) throw this.childrenErr;
    return this.children.get(parentID) ?? null;
  }
  async writeAttrs(): Promise<api.WorkItem> {
    throw new Error('fake hub: writeAttrs');
  }
  async workItemNotes(): Promise<api.RunNotesList> {
    throw new Error('fake hub: workItemNotes');
  }
  async markNote(): Promise<api.RunNote> {
    throw new Error('fake hub: markNote');
  }
  async writeRunSummary(): Promise<api.RunSummaryRecord> {
    throw new Error('fake hub: writeRunSummary');
  }
}

/** newRuntime: a RuntimeCore over cfg (dataDir defaulted under dir) and hub. */
export function newRuntime(dir: string, cfg: Config = {}, hub: FakeHub = new FakeHub()): { r: RuntimeCore; hub: FakeHub } {
  const r = newRuntimeCore({ dataDir: path.join(dir, 'data'), ...cfg }, hub);
  return { r, hub };
}

/** newJob: a JobCore for wi with its capsule under dir/capsules and its git-dir under dir/git. */
export function newJob(dir: string, wi: string, fields: Partial<JobCore> = {}): JobCore {
  const capsuleDir = path.join(dir, 'capsules', wi);
  const j = jobFromRecord({
    work_item_id: wi, project: 'proj', session_id: 'sess-' + wi, session_fingerprint: 'fp', state: 'running',
    capsule_dir: capsuleDir, git_dir: path.join(dir, 'git', wi + '.git'), remote_url: '', clean_pause: false,
    spawn_n: 0, recover_fails: 0, transcript: '', bundle_name: '', agent_pid: 0, agent_started_at: '',
  });
  Object.assign(j, fields);
  return j;
}

/** laneMissingDetail: runtime.go:1252 LaneMissingDetail. */
export function laneMissingDetail(bundle: string, set: LaneSet): string {
  let where = `${set.builtin} has no ${bundle}/${WorkflowFile}`;
  if (set.user !== '') where += `, and neither has the workspace's user lanes ${set.user}`;
  return `${CodeLaneMissing} the work item's lane ${bundle} is not in this daemon's lane set (${where}); nothing is claimed — re-bind a queued work item to an installed lane (pf file edit <wi> --bundle <lane>), cancel any other and file it again`;
}

export interface TestHost extends SceneHost {
  calls: string[];
}

/**
 * testHost: a SceneHost over r's workflowsDir; ws is the workspace project "proj" maps to, or a project → workspace
 * map (the user lanes under <ws>/.polyforge/workflows). The claim-time writes are recorded in calls, not performed.
 */
export function testHost(r: RuntimeCore, ws: string | Record<string, string> = ''): TestHost {
  const calls: string[] = [];
  const wsOf = (project: string): string => (typeof ws === 'string' ? (project === 'proj' ? ws : '') : (ws[project] ?? ''));
  const laneSet = (project: string): LaneSet => LaneSet.forWorkspace(r.cfg.workflowsDir ?? '', wsOf(project));
  const readLane = async (project: string, bundle: string): Promise<Lane | null> => {
    if (bundle === '' || (r.cfg.workflowsDir ?? '') === '') return null;
    const { lane, error } = laneSet(project).load(bundle);
    if (error !== null) throw new WrappedError(`workflow bundle ${bundle} refused: `, error);
    return lane;
  };
  const bundleNotInstalled = (project: string, bundle: string): Error | null =>
    (r.cfg.workflowsDir ?? '') === '' ? null : new Error(laneMissingDetail(bundle, laneSet(project)));
  const refused = (wi: string, why: string): PfError => new PfError(ERROR_CODES.ErrDaemonWorkspaceYaml,
    `the workflow bundle of ${wi} refused the claim before it was made (the work item stays queued): ${why}`);
  return {
    calls,
    laneSet,
    readLane,
    async checkBundle(wi, project, bundle) {
      if (bundle === '') return;
      if (bundle === SharedDir) throw refused(wi, `"${SharedDir}" holds the shared step definitions and is not a workflow bundle`);
      let ferr: Error | null = null;
      let lane: Lane | null = null;
      try {
        lane = await readLane(project, bundle);
      } catch (e) {
        ferr = e as Error;
      }
      if (ferr === null && lane === null) ferr = bundleNotInstalled(project, bundle);
      if (ferr !== null) throw refused(wi, ferr.message);
    },
    bundleNotInstalled,
    // the lane set's resolution (a work item with no pin; the runtime-core suite drives the pinned ones)
    async resolveLane(project, bundle) {
      const res = laneSet(project).resolve(bundle);
      return res.ok ? { dir: res.dir, source: res.source, pin: null, backfill: false } : null;
    },
    async refreshInstalls() {},
    async unconfirmed() {
      return [];
    },
    async laneChanged(_j, source, before, after, why) {
      calls.push(`laneChanged ${source} ${before} ${after} (${why})`);
    },
    claimRefused(err) {
      const pe = asPfError(err);
      return pe !== null && pe.httpStatus < 500;
    },
    async call(_signal, wi, fn) {
      calls.push('call ' + wi);
      await fn();
    },
    async fixTargetBranch(j) {
      calls.push('fixTargetBranch');
      return j.targetBranch;
    },
    async writeRecalledMemories() {
      calls.push('writeRecalledMemories');
    },
    async writeMemoryPolicy() {
      calls.push('writeMemoryPolicy');
    },
    async writeSkippedSteps() {
      calls.push('writeSkippedSteps');
    },
    async writeStepModes() {
      calls.push('writeStepModes');
    },
    async writePendingStepOverrides() {
      calls.push('writePendingStepOverrides');
    },
    async writeClaimedStepParams() {
      calls.push('writeClaimedStepParams');
    },
  };
}

/** chmodTree makes a tree writable again (a sealed scene) so the test can inspect or remove it. */
export function unseal(dir: string): void {
  spawnSync('chmod', ['-R', 'u+rwX', dir]);
}

// --- the claim scene and the hub ---

/** makeHubRepo creates the EMPTY bare capsule repo aihub creates at claim (shallow carrier pushes taken, HEAD → main). */
export function makeHubRepo(bare: string): string {
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(path.dirname(bare), 'init', '--bare', '-q', bare);
  git(bare, '--git-dir=' + bare, 'config', 'receive.shallowUpdate', 'true');
  git(bare, '--git-dir=' + bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return bare;
}

/** hubRef answers a ref of a bare repo ("" when it has none). */
export function hubRef(bare: string, ref: string): string {
  const r = spawnSync('git', ['--git-dir=' + bare, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

/**
 * claimScene is runtime.go:1086's claimScene without the sealed-head guard (D1d's): the fresh clone, the graft of a
 * staged chain, the materialize.
 */
export async function claimScene(r: RuntimeCore, host: SceneHost, j: JobCore): Promise<void> {
  const { prepareCapsule, adoptStaged, materialize } = await import('../../src/runtime/scene/index.ts');
  await prepareCapsule(r, null, j);
  await adoptStaged(r, host, null, j);
  await materialize(r, host, null, j);
}
