// branchsweep.ts — the built-in schedule branch-sweep: the ticket branches a delivery lane pushed
// (`polyforge/<project>-<seq>`, the publish step's name) are deleted from the project's repositories once the work
// item landed — done, and the branch's head is in the target branch — or was canceled the configured days ago with
// nothing pushed to it since. Every other branch stays: another name, a work item in any other state, one this hub
// does not know, a merged head that is not the target's.
//
// Deleting is a write on someone's remote, so it is the repository's own choice, made where its maintainers decide
// what lands: `.polyforge/branch-sweep.conf` on the target branch. Without `delete=true` there the sweep only lists
// what it would delete. A deletion is compare-and-set on the head the sweep judged (a push meanwhile refuses it), and
// each one leaves a comment on its work item naming the head, from which the branch can be pushed back.
//
// One host sweeps a project at a time: the project's schedule lease, as a locked schedule's run takes it.
//
// Reach: the scheduler only; a step or task agent reaches no part of it. git runs with the station's own environment
// (the host's credentials, as a claim's clone), GIT_* dropped and prompts off.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import { wistatus, type api } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { LockRenewEveryMs, ScheduleLeaseKind } from './runner.ts';

export const BranchSweepName = 'branch-sweep';
export const BranchSweepConf = '.polyforge/branch-sweep.conf';
/** The prefix the delivery lanes' publish step names a ticket branch with (workflows/_shared/skills/publish.md). */
export const TicketBranchPrefix = 'polyforge/';
export const DefaultCanceledDays = 7;

export interface SweepConf {
  delete: boolean;
  canceledDays: number;
}

/** parseSweepConf: `delete=true|false`, `canceled_days=<N ≥ 0>` (0: canceled branches stay); # and blank lines skipped. */
export function parseSweepConf(text: string): SweepConf {
  const c: SweepConf = { delete: false, canceledDays: DefaultCanceledDays };
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = eq < 0 ? line : line.slice(0, eq).trim();
    const value = eq < 0 ? '' : line.slice(eq + 1).trim();
    if (key === 'delete' && (value === 'true' || value === 'false')) c.delete = value === 'true';
    else if (key === 'canceled_days' && /^[0-9]{1,4}$/.test(value)) c.canceledDays = Number(value);
    else throw new Error(`${BranchSweepConf}:${i + 1}: ${JSON.stringify(line)} is neither delete=true|false nor canceled_days=<days>`);
  });
  return c;
}

export const VerdictLanded = 'landed';
export const VerdictCanceled = 'canceled';
export const VerdictKeep = 'keep';

export const ActionDeleted = 'deleted';
export const ActionWouldDelete = 'would_delete';
export const ActionKept = 'kept';
export const ActionRefused = 'refused';

export interface SweepItem {
  repo: string;
  branch: string;
  head: string;
  work_item: string;
  status: string;
  verdict: string;
  action: string;
  why: string;
}

export interface SweepReport {
  at: string;
  project: string;
  items: SweepItem[];
  errors: string[];
}

export type SweepHub = Pick<AihubClient, 'getProject' | 'getWorkItem' | 'addComment' | 'acquireLease' | 'renewLease' | 'releaseLease'>;

/** One git call: its exit code, stdout and stderr. */
export type GitRun = (cwd: string, args: string[]) => Promise<{ code: number; out: string; err: string }>;

/** gitRun: git under the station's environment, GIT_* dropped, no prompt, killed past two minutes. */
export const gitRun: GitRun = (cwd, args) =>
  new Promise((resolve) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('GIT_')) env[k] = v;
    env.GIT_TERMINAL_PROMPT = '0';
    env.LC_ALL = 'C';
    const p = spawn('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
    p.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    p.stderr.on('data', (c: Buffer) => (err = (err + c.toString('utf8')).slice(-4000)));
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out: '', err: e.message });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out, err });
    });
  });

export interface SweepDeps {
  dataDir: string;
  hub: SweepHub;
  log(line: string): void;
  now(): Date;
  git?: GitRun;
}

function slugSeq(project: string, branch: string): number | null {
  const m = /^([0-9]{1,9})$/.exec(branch.slice(TicketBranchPrefix.length + project.length + 1));
  if (!branch.startsWith(`${TicketBranchPrefix}${project}-`) || m === null) return null;
  return Number(m[1]);
}

/** sweepRepo: one repository of project — what is on its remote, what each ticket branch's work item says. */
async function sweepRepo(d: SweepDeps, project: string, repo: api.ProjectRepo, report: SweepReport): Promise<void> {
  const git = d.git ?? gitRun;
  const dir = join(d.dataDir, 'branch-sweep', project, `${repo.name}.git`);
  const must = async (args: string[]): Promise<string> => {
    const r = await git(dir, args);
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${r.err.trim() || 'exit ' + r.code}`);
    return r.out;
  };
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
    await must(['init', '-q', '--bare']);
  }
  await git(dir, ['remote', 'remove', 'origin']);
  await must(['remote', 'add', 'origin', repo.url]);
  const head = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(await must(['ls-remote', '--symref', 'origin', 'HEAD']));
  const target = head?.[1] ?? 'main';
  const branches: { branch: string; head: string; seq: number }[] = [];
  for (const line of (await must(['ls-remote', '--heads', 'origin'])).split('\n')) {
    const [sha, ref] = line.split('\t');
    if (!sha || !ref?.startsWith('refs/heads/')) continue;
    const branch = ref.slice('refs/heads/'.length);
    const seq = slugSeq(project, branch);
    if (seq !== null) branches.push({ branch, head: sha, seq });
  }
  if (branches.length === 0) return;
  await must(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${target}:refs/sweep/target`,
    ...branches.map((b) => `+refs/heads/${b.branch}:refs/sweep/b/${b.branch}`)]);
  const confText = await git(dir, ['show', `refs/sweep/target:${BranchSweepConf}`]);
  const conf = parseSweepConf(confText.code === 0 ? confText.out : '');
  const now = d.now().getTime();
  for (const b of branches) {
    const item: SweepItem = { repo: repo.name, branch: b.branch, head: b.head, work_item: `${project}#${b.seq}`, status: '', verdict: VerdictKeep, action: ActionKept, why: '' };
    report.items.push(item);
    let wi: api.WorkItem;
    try {
      wi = await d.hub.getWorkItem(item.work_item);
    } catch (err) {
      item.why = asPfError(err)?.code === 'CORE-404' ? 'no such work item on this AIHub' : `the work item could not be read: ${errorText(err)}`;
      continue;
    }
    item.status = wi.status ?? '';
    if (item.status === wistatus.StatusDone) {
      const anc = await git(dir, ['merge-base', '--is-ancestor', `refs/sweep/b/${b.branch}`, 'refs/sweep/target']);
      if (anc.code === 0) item.verdict = VerdictLanded;
      else item.why = `done, but its head is not in ${target}`;
    } else if (item.status === wistatus.StatusCanceled) {
      const closed = Date.parse(wi.closed_at ?? '');
      const pushedAt = Number((await must(['log', '-1', '--format=%ct', `refs/sweep/b/${b.branch}`])).trim()) * 1000;
      if (conf.canceledDays === 0) item.why = 'canceled branches stay (canceled_days=0)';
      else if (Number.isNaN(closed)) item.why = 'canceled, with no close time';
      else if (now - closed < conf.canceledDays * 86_400_000) item.why = `canceled less than ${conf.canceledDays} days ago`;
      else if (pushedAt > closed) item.why = 'a commit was made on it after the cancel';
      else item.verdict = VerdictCanceled;
    } else {
      item.why = `the work item is ${item.status}`;
    }
    if (item.verdict === VerdictKeep) continue;
    if (!conf.delete) {
      item.action = ActionWouldDelete;
      item.why = `${BranchSweepConf} on ${target} has no delete=true`;
      continue;
    }
    const push = await git(dir, ['push', '-q', `--force-with-lease=refs/heads/${b.branch}:${b.head}`, 'origin', `:refs/heads/${b.branch}`]);
    if (push.code !== 0) {
      item.action = ActionRefused;
      item.why = push.err.trim() || `exit ${push.code}`;
      continue;
    }
    item.action = ActionDeleted;
    const why = item.verdict === VerdictLanded ? 'the work item landed' : `the work item was canceled more than ${conf.canceledDays} days ago`;
    await d.hub.addComment(wi.id, {
      body: `Ticket branch \`${b.branch}\` of ${repo.name} deleted at ${b.head} (${why}). To bring it back: git push origin ${b.head}:refs/heads/${b.branch}`,
    } as api.AddCommentRequest).catch((err) => d.log(`daemon: branch-sweep ${project}: ${b.branch} deleted, but the comment on ${item.work_item} failed: ${errorText(err)}`));
  }
}

/** sweepProject: every repository of project; the report is also written to <data-dir>/branch-sweep/<project>.json. */
export async function sweepProject(d: SweepDeps, project: string): Promise<SweepReport> {
  const report: SweepReport = { at: d.now().toISOString(), project, items: [], errors: [] };
  const raw = await d.hub.getProject(project);
  const repos = ((raw === null ? null : (JSON.parse(raw.toString('utf8')) as api.Project))?.repos ?? []).filter((r) => (r.url ?? '') !== '');
  for (const repo of repos) {
    try {
      await sweepRepo(d, project, repo, report);
    } catch (err) {
      report.errors.push(`${repo.name}: ${errorText(err)}`);
    }
  }
  const dir = join(d.dataDir, 'branch-sweep');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${project}.json`);
  await writeFile(path + '.tmp', JSON.stringify(report, null, 2) + '\n');
  await rename(path + '.tmp', path);
  const count = (a: string) => report.items.filter((x) => x.action === a).length;
  const parts = [
    count(ActionDeleted) > 0 ? `${count(ActionDeleted)} deleted` : '',
    count(ActionWouldDelete) > 0 ? `${count(ActionWouldDelete)} would be deleted (no delete=true in ${BranchSweepConf})` : '',
    count(ActionRefused) > 0 ? `${count(ActionRefused)} refused` : '',
    report.errors.length > 0 ? `errors: ${report.errors.join('; ')}` : '',
  ].filter((x) => x !== '');
  if (parts.length > 0) d.log(`daemon: branch-sweep ${project}: ${parts.join(', ')} — ${path}`);
  return report;
}

/** BranchSweep: the built-in's handler — each project of the Cell under its schedule lease, one at a time. */
export class BranchSweep {
  readonly #d: SweepDeps & { projects(): string[] };

  constructor(d: SweepDeps & { projects(): string[] }) {
    this.#d = d;
  }

  async run(): Promise<void> {
    for (const project of this.#d.projects()) {
      const rid = 'sch_' + randomBytes(8).toString('hex');
      let token: string;
      try {
        token = (await this.#d.hub.acquireLease(ScheduleLeaseKind, { key: BranchSweepName, request_id: rid, work_item: '', project } as api.LeaseAcquire)).token ?? '';
      } catch (err) {
        if (!/LEASE_HELD/.test(String(asPfError(err)?.extra?.text ?? ''))) this.#d.log(`daemon: branch-sweep ${project}: the lock could not be taken: ${errorText(err)}`);
        continue;
      }
      const renew = setInterval(() => {
        void this.#d.hub.renewLease(ScheduleLeaseKind, { key: BranchSweepName, request_id: rid, work_item: '', project, token } as api.LeaseRenew).catch(() => {});
      }, LockRenewEveryMs);
      try {
        await sweepProject(this.#d, project);
      } catch (err) {
        this.#d.log(`daemon: branch-sweep ${project}: ${errorText(err)}`);
      } finally {
        clearInterval(renew);
        await this.#d.hub.releaseLease(ScheduleLeaseKind, { key: BranchSweepName, request_id: rid, work_item: '', project, token } as api.LeaseRelease).catch(() => {});
      }
    }
  }
}
