// rehearsal.ts — the built-in handler rehearsal: files a project's release rehearsal when its declared rule says so
// (pf-core decideRehearsal: a new environment, a release path or a fix landed, the day's slot). It reads each repo's
// `.polyforge/rehearsal.json` on its default branch through this host's bare copy, runs only where this host has every
// capability the declaration requires (the host holding the release environment), and computes the environment
// fingerprint here, once: the rehearsal work item carries it (attrs rehearsal_start) and the lane records it, so the
// next comparison is against the very value this host computed. The work item is filed ready on the lane, once per
// head and fingerprint (the idempotency key), whichever host fires first.
//
// The lane and the attrs key are the schedule's params, never this file's. The copies live under
// <data-dir>/rehearsal-cache/<project>/<repo>.git.
//
// Reach: the scheduler only; a step or task agent reaches no part of it.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import { wistatus, type api } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { errorText } from '@polyforge/pf-core/errors';
import { decideRehearsal, loadRehearsal, RehearsalRel, type RehearsalLanding } from '@polyforge/pf-core/workflow';
import { command, env as gitEnv } from '@polyforge/pf-engine/taskrepo';
import type { CapabilityFacts } from './capabilities.ts';
import type { BuiltinRun } from './landingbatches.ts';
import { CheckEnvAllowlist } from './runner.ts';

/** The handler's name (a Bundle schedule's run.builtin). */
export const BuiltinRehearsal = 'rehearsal';
/** The wrap attr a rehearsal records, and the known reds' attrs key and source. */
export const RehearsalRecordAttr = 'rehearsal';
export const KnownRedAttr = 'known_red';
export const KnownRedSourceL3 = 'l3';
export const RehearsalListLimit = 200;
export const RehearsalGitTimeoutMs = 120_000;
export const FingerprintTimeoutMs = 120_000;

/** The AIHub calls the trigger makes (the Cell's machine-signed client). */
export interface RehearsalHub {
  getProject(idOrName: string): Promise<Buffer | null>;
  listWorkItems(f: { project?: string; bundle?: string; attrs?: string[] | null; limit?: number }): Promise<api.WorkItem[] | null>;
  /** source: the station's stamp, sent signed so AIHub takes it */
  createWorkItemIdempotent(req: CreateWorkItemRequest, source?: string): Promise<{ workItem: api.WorkItem; created: boolean }>;
}

/** What the trigger reads from its Cell. */
export interface RehearsalDeps {
  dataDir: string;
  /** the Bundle's workflows dir: env-fingerprint is its _shared/scripts/env-fingerprint */
  workflowsDir: string;
  hub: RehearsalHub;
  /** the project's mapped workspace ('' when the Cell maps none): its `.repo/<name>` clones are the probe's tree */
  workspaceFor(project: string): string;
  /** the capabilities this host has in a workspace, its first check awaited (null: still unknown) */
  capabilities(ws: string): Promise<CapabilityFacts>;
  env: Readonly<Record<string, string | undefined>>;
  log(line: string): void;
  now(): Date;
}

function objectAt(o: unknown, key: string): Record<string, unknown> | null {
  if (o === null || typeof o !== 'object') return null;
  const v = (o as Record<string, unknown>)[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function safeName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith('.git');
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await command(AbortSignal.timeout(RehearsalGitTimeoutMs), gitEnv(null), dir, ...args).run();
  if (r.err) {
    const msg = r.stderr.trim();
    throw new Error(`git ${args[0] ?? ''}: ${msg !== '' ? msg : r.err.message}`, { cause: r.err });
  }
  return r.stdout;
}

/** run: argv in cwd with only the allowlisted environment; its exit code and stdout (killed past the timeout). */
function run(argv: string[], cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const e: Record<string, string> = {};
    for (const k of CheckEnvAllowlist) if (env[k] !== undefined) e[k] = env[k]!;
    const p = spawn(argv[0]!, argv.slice(1), { cwd, env: e, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const out: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid!, 'SIGKILL');
      } catch {
        // gone already
      }
    }, FingerprintTimeoutMs);
    p.stdout.on('data', (c: Buffer) => out.push(c));
    p.on('error', () => {
      clearTimeout(timer);
      resolve({ code: 127, out: '' });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 128, out: Buffer.concat(out).toString('utf8') });
    });
  });
}

/** envFingerprint: sha256 of this host's environment lines and the repository's probe, run in its clone. */
export async function envFingerprint(workflowsDir: string, clone: string, probe: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const parts: string[] = [];
  for (const argv of [['bash', join(workflowsDir, '_shared', 'scripts', 'env-fingerprint'), clone], [...probe]]) {
    if (argv.length === 0) continue;
    const r = await run(argv, clone, env);
    parts.push(`${r.code}\n${r.out}`);
  }
  return createHash('sha256').update(parts.join('\n--\n')).digest('hex');
}

/** The landings after since up to head on the copy's first-parent chain, oldest first, with the files each changed. */
async function landingsSince(dir: string, since: string, head: string): Promise<RehearsalLanding[] | null> {
  if (since === '' || (await git(dir, 'merge-base', '--is-ancestor', since, head).then(() => true, () => false)) === false) return null;
  const out = await git(dir, 'log', '--first-parent', '--diff-merges=first-parent', '--name-only', '--reverse', '--format=@@%H', `${since}..${head}`);
  const lands: RehearsalLanding[] = [];
  for (const block of out.split('@@').filter((b) => b.trim() !== '')) {
    const [sha, ...files] = block.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    lands.push({ sha: sha!, files });
  }
  return lands;
}

/**
 * rehearsalTrigger: the handler bound to its Cell's deps — one run over one project. A repo that cannot be read is
 * logged and skipped; one rehearsal at most is filed per run (the lane holds a project to one unfinished rehearsal).
 */
export function rehearsalTrigger(d: RehearsalDeps): (r: BuiltinRun) => Promise<void> {
  const noted = new Map<string, string>();
  const note = (topic: string, line: string): void => {
    if (noted.get(topic) === line) return;
    noted.set(topic, line);
    d.log(line);
  };
  return async (r) => {
    const project = r.project;
    if (project === '') return;
    const lane = r.params.lane ?? '';
    const startKey = r.params.attr ?? '';
    if (lane === '' || startKey === '') throw new Error('the schedule names no lane or attr param');
    const raw = await d.hub.getProject(project);
    const repos = ((raw === null ? null : (JSON.parse(raw.toString('utf8')) as { repos?: api.ProjectRepo[] | null }))?.repos ?? [])
      .filter((x) => safeName(x.name) && x.url !== '');
    if (repos.length === 0) return;
    const ws = d.workspaceFor(project);
    if (ws === '') return;
    const rehearsals = ((await d.hub.listWorkItems({ project, bundle: lane, limit: RehearsalListLimit })) ?? []).sort((a, b) => b.seq - a.seq);
    const open = rehearsals.some((it) => !wistatus.isTerminal(it.status));
    const cache = join(d.dataDir, 'rehearsal-cache', project);
    await mkdir(cache, { recursive: true, mode: 0o700 });
    for (const repo of repos) {
      const dir = join(cache, repo.name + '.git');
      let head: string;
      let text: string;
      let branch: string;
      try {
        if (!existsSync(join(dir, 'HEAD'))) await git(cache, 'init', '--quiet', '--bare', '--template=', dir);
        const sym = await git(dir, 'ls-remote', '--symref', '--', repo.url, 'HEAD');
        branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(sym)?.[1] ?? '';
        if (branch === '') continue;
        await git(dir, 'fetch', '--quiet', '--no-tags', '--force', '--', repo.url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
        head = (await git(dir, 'rev-parse', `refs/remotes/origin/${branch}`)).trim();
        text = await git(dir, 'show', `${head}:${RehearsalRel}`).catch(() => '');
        noted.delete(`read:${project}:${repo.name}`);
      } catch (err) {
        note(`read:${project}:${repo.name}`, `daemon: schedule ${r.name} (${project}): ${repo.name} is not read: ${errorText(err)}`);
        continue;
      }
      if (text === '') continue;
      const loaded = loadRehearsal(text);
      if (loaded.rehearsal === null) {
        note(`decl:${project}:${repo.name}`, `daemon: schedule ${r.name} (${project}): ${repo.name}'s ${RehearsalRel} is refused: ${loaded.errors.map((e) => `${e.code} ${e.path} ${e.message}`).join('; ')}`);
        continue;
      }
      const decl = loaded.rehearsal;
      const caps = await d.capabilities(ws);
      if (caps.have === null || !decl.requires.every((c) => caps.have!.has(c))) continue;
      const clone = join(ws, '.repo', repo.name);
      if (!existsSync(clone)) {
        note(`clone:${project}:${repo.name}`, `daemon: schedule ${r.name} (${project}): no clone ${clone} to fingerprint the environment in`);
        continue;
      }
      const fp = await envFingerprint(d.workflowsDir, clone, decl.probe, d.env);
      let last: { commit: string; envFingerprint: string; at: Date } | null = null;
      for (const it of rehearsals) {
        if (it.status !== wistatus.StatusDone) continue;
        const rec = objectAt(objectAt(objectAt(it.attrs, RehearsalRecordAttr), 'repos'), repo.name);
        if (rec === null || typeof rec.commit !== 'string') continue;
        last = { commit: rec.commit, envFingerprint: typeof rec.env_fingerprint === 'string' ? rec.env_fingerprint : '', at: new Date(it.created_at) };
        break;
      }
      const lands = last === null ? [] : ((await landingsSince(dir, last.commit, head).catch(() => null)) ?? []);
      let fixLanded = false;
      if (last !== null) {
        const reds = (await d.hub.listWorkItems({ project, attrs: [`${KnownRedAttr}.branch:${branch}`], limit: RehearsalListLimit })) ?? [];
        fixLanded = reds.some((it) => {
          const kr = objectAt(it.attrs, KnownRedAttr);
          return kr?.source === KnownRedSourceL3 && kr.state === 'open' && it.status === wistatus.StatusDone && new Date(it.updated_at) > last!.at;
        });
      }
      const decision = decideRehearsal({ now: d.now(), rehearsal: decl, head, landings: lands, last, envFingerprint: fp, open, fixLanded });
      if (!decision.fire) continue;
      const req: CreateWorkItemRequest = {
        project,
        goal: `演练 ${branch} @ ${head.slice(0, 12)}`,
        content: `由内置定时任务 ${r.name} 发起发布演练：${repo.name} 的 ${branch} 在 ${head}。原因（${decision.trigger}）：${decision.why}。\n`,
        bundle_name: lane,
        status: wistatus.StatusReady,
        attrs: {
          [startKey]: { trigger: decision.trigger, env_fingerprint: fp, repo: repo.name, head },
          ...(decl.requires.length > 0 ? { required_capabilities: [...decl.requires] } : {}),
        },
        idempotency_key: `${r.name}:${repo.name}:${decision.key}`,
      };
      const filed = await d.hub.createWorkItemIdempotent(req, wistatus.SourceSchedulePrefix + r.name);
      crashAt('schedule.filed');
      if (filed.created) d.log(`daemon: schedule ${r.name} (${project}): ${decision.trigger}: filed ${filed.workItem.slug || filed.workItem.id} for ${repo.name} at ${head.slice(0, 12)}`);
      return;
    }
  };
}
