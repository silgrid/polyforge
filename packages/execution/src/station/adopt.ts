import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { LanePin } from '@polyforge/contract';
import { ERROR_CODES, type cli } from '@polyforge/contract/host';
import { errorText, GoRawJSON, PfError, writeAsync } from '@polyforge/kernel';
import { cloneRepo } from '../taskrepo/index.ts';
import { capsuleDir } from '../guard/index.ts';
import type { ClaimRepo, LaneClaimOptions } from './laneclaim.ts';

const command = promisify(execFile);
async function git(cwd: string, signal: AbortSignal | undefined, ...args: string[]) {
  const { stdout } = await command('git', args, { cwd, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout.trim();
}

type Staged = { store: string; pin: LanePin; refs: Record<string, string> };

// User-only staging. The CLI binds an unbound ticket after it receives the lane name.
export function adoption(root: string, hub: LaneClaimOptions['hub'], lanes: LaneClaimOptions['lanes']) {
  const dir = join(root, '.adopt');
  const path = (wi: string) => join(dir, `${wi}.json`);
  function read(wi: string): Staged | undefined {
    return existsSync(path(wi)) ? JSON.parse(readFileSync(path(wi), 'utf8')) : undefined;
  }
  function refusal(reason: string) {
    return new PfError(ERROR_CODES.ErrDaemonConflict, reason, new GoRawJSON(JSON.stringify({ reason })));
  }
  async function adopt(ref: string, bundle: string, signal?: AbortSignal): Promise<cli.AdoptResponse> {
    if (!isAbsolute(bundle)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Expected an absolute bundle path');
    const raw = await hub.getWorkItemRaw(ref, true);
    if (!raw) throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `Cannot read ${ref}`);
    const item = JSON.parse(raw.toString());
    if (!['draft', 'needs_owner', 'ready'].includes(item.status) || existsSync(join(root, '.claims', item.id))
        || item.attrs?.events?.some((event: { type: string }) => event.type === 'session_claimed')) {
      throw refusal('ADOPT_NOT_IN_PREPARATION');
    }
    await mkdir(dir, { recursive: true });
    const store = await mkdtemp(join(dir, `${item.id}-`));
    const run = (...args: string[]) => git(store, signal, ...args);
    try {
      await run('init', '--bare', '-q');
      await run('bundle', 'verify', bundle);
      await run('fetch', '--quiet', '--no-tags', bundle, 'refs/heads/main:refs/heads/main',
        'refs/pf-task/*:refs/pf-task/*', 'refs/pf-wip/*:refs/pf-wip/*');
      const head = await run('rev-parse', 'refs/heads/main');
      const source = JSON.parse(await run('show', `${head}:run.json`));
      const pin: LanePin = source.lane.lane_pin;
      if (!source.wi || !pin?.name || !pin.hash) throw new Error('Invalid run.json');
      if (item.bundle_name && item.bundle_name !== pin.name) throw refusal('ADOPT_LANE_MISMATCH');
      const { header } = await lanes.read(pin.name, pin);
      const done = new Set<string>();
      if (await run('ls-tree', '--name-only', head, 'handoffs.jsonl')) {
        const rows = await run('show', `${head}:handoffs.jsonl`);
        for (const line of rows.split('\n').filter(Boolean)) {
          const handoff = JSON.parse(line);
          if (handoff.status === 'done') done.add(handoff.step);
        }
      }
      const required = [...done, source.step].filter(Boolean);
      if (required.some(id => !header.steps.some(s => s.id === id))) throw refusal('ADOPT_LANE_UNFIT');
      const lines = await run('for-each-ref', '--format=%(refname) %(objectname)', 'refs/pf-task/', 'refs/pf-wip/');
      const refs = Object.fromEntries(lines.split('\n').filter(Boolean).map(line => line.split(' ')));
      const names = (prefix: string) => Object.keys(refs).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
      const previous = read(item.id);
      await writeAsync(path(item.id), Buffer.from(JSON.stringify({ store, pin, refs })), 0o600);
      if (previous) await rm(previous.store, { recursive: true, force: true }).catch(() => {});
      return {
        work_item_id: item.id, source_work_item: source.wi, lane: pin.name, bound_lane: item.bundle_name ?? '', head,
        current_step: source.step, workflow_status: source.status, steps_done: [...done],
        task_refs: names('refs/pf-task/'), wip_refs: names('refs/pf-wip/'),
      };
    } catch (err) {
      await rm(store, { recursive: true, force: true });
      if (err instanceof PfError || signal?.aborted) throw err;
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `Cannot adopt bundle: ${errorText(err)}`);
    }
  }
  async function restore(wi: string, repos: ClaimRepo[], signal?: AbortSignal) {
    const staged = read(wi);
    if (!staged) return;
    const { store, refs } = staged;
    const dest = join(capsuleDir(root, wi), 'repos');
    for (const ref of Object.keys(refs)) {
      if (!repos.some(repo => repo.name === ref.split('/').slice(2).join('/'))) throw new Error(`Missing repository for ${ref}`);
    }
    for (const repo of repos) {
      const task = `refs/pf-task/${repo.name}`;
      const wip = `refs/pf-wip/${repo.name}`;
      const carriers = [task, wip].filter(k => refs[k]);
      if (!carriers.length) continue;
      if (!repo.name || repo.name.includes('/') || repo.name === '..' || repo.name === '.') throw new Error('Invalid repository name');
      const repoDir = join(dest, repo.name);
      await cloneRepo(dest, repo.name, repo.source, (cwd, ...args) => git(cwd, signal, ...args));
      await git(repoDir, signal, 'fetch', '--no-tags', store, ...carriers);
      if (refs[task]) repo.adopt = refs[task];
      if (refs[wip]) repo.wip = refs[wip];
    }
  }
  return { read, adopt, restore };
}
