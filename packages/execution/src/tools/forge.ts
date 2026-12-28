import { setTimeout as delay } from 'node:timers/promises';
import { MERGE_WAIT_MS, type ForgeCheck, type ForgeInput, type MergeResult, type ToolForge } from './git.ts';
import type { Repo } from './index.ts';

type Pull = { number: number; url: string; headRefOid: string; state: string; mergeCommit?: { oid: string } };
type CheckRow = { name: string; state: string; bucket: string };
type CommandError = Error & { code?: number | string | null; stdout?: string; stderr?: string };
const POLL_MS = 5_000;
function failure(error: unknown) {
  const e = error as CommandError;
  return { code: typeof e?.code === 'number' ? e.code : undefined, out: typeof e?.stdout === 'string' ? e.stdout.trim() : undefined, err: `${typeof e?.stderr === 'string' ? e.stderr : ''}\n${e?.message ?? ''}` };
}
export function pullRequests(port: {
  run(repo: Repo, command: 'git' | 'gh', args: string[], signal?: AbortSignal): Promise<string>;
  record: ToolForge['record'];
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): ToolForge {
  const now = port.now ?? Date.now;
  const wait = port.wait ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }));
  async function remote({ repo }: ForgeInput, signal?: AbortSignal) {
    return (await port.run(repo, 'git', ['ls-remote', 'origin', `refs/heads/${repo.branch}`], signal)).trim().split(/\s+/)[0];
  }
  async function pull({ repo }: ForgeInput, signal?: AbortSignal): Promise<Pull | undefined> {
    const raw = await port.run(repo, 'gh', ['pr', 'list', '--head', repo.branch, '--base', repo.target, '--state', 'all', '--limit', '1', '--json', 'number,url,state,headRefOid,mergeCommit'], signal);
    return JSON.parse(raw)[0];
  }
  async function requiredChecks({ repo }: ForgeInput, signal?: AbortSignal): Promise<string[]> {
    let raw: string;
    try {
      raw = await port.run(repo, 'gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(repo.target)}`], signal);
    } catch (error) {
      const e = failure(error);
      if (e.code === 1 && /HTTP\s+40[34]\b/i.test(e.err)) return [];
      throw error;
    }
    const parsed = JSON.parse(raw.trim() || '[]') as unknown;
    const pages = Array.isArray(parsed) ? parsed : [];
    const rules = pages.flatMap(page => Array.isArray(page) ? page : [page]) as { type?: unknown; parameters?: { required_status_checks?: { context?: unknown }[] } }[];
    const names = new Set<string>();
    for (const rule of rules) {
      if (rule?.type !== 'required_status_checks') continue;
      for (const check of rule.parameters?.required_status_checks ?? []) if (typeof check?.context === 'string' && check.context) names.add(check.context);
    }
    return [...names];
  }
  async function readChecks({ repo }: ForgeInput, number: number, signal?: AbortSignal): Promise<CheckRow[]> {
    let raw: string;
    try {
      raw = await port.run(repo, 'gh', ['pr', 'checks', String(number), '--json', 'name,state,bucket'], signal);
    } catch (error) {
      const e = failure(error);
      if ((e.code === 1 || e.code === 8) && e.out !== undefined) raw = e.out;
      else throw error;
    }
    const rows = JSON.parse(raw.trim() || '[]') as { name?: unknown; state?: unknown; bucket?: unknown }[];
    if (!Array.isArray(rows)) throw new Error('Invalid pull request checks output');
    return rows.map(row => ({ name: String(row?.name ?? ''), state: String(row?.state ?? ''), bucket: String(row?.bucket ?? '').toLowerCase() }));
  }
  function requiredState(required: string[], checks: CheckRow[]) {
    const pending: string[] = [], failed: string[] = [];
    for (const name of required) {
      const same = checks.filter(check => check.name === name);
      if (!same.length || same.some(check => check.bucket === 'pending')) { pending.push(name); continue; }
      const latest = same.at(-1)!;
      if (latest.bucket !== 'pass' && latest.bucket !== 'skipping') failed.push(`${name} (${latest.state || latest.bucket})`);
    }
    return { pending, failed };
  }
  async function waitForChecks(input: ForgeInput, number: number, required: string[], signal?: AbortSignal): Promise<CheckRow[]> {
    const deadline = input.deadline ?? now() + MERGE_WAIT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const checks = await readChecks(input, number, signal);
      const state = requiredState(required, checks);
      if (state.failed.length) throw new Error(`Required checks failed: ${state.failed.join(', ')}`);
      if (!state.pending.length) return checks;
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error(`Timed out waiting for required checks: ${state.pending.join(', ')}`);
      await wait(Math.min(POLL_MS, remaining), signal);
      signal?.throwIfAborted();
    }
  }
  const listed = (checks: CheckRow[] | undefined): ForgeCheck[] | undefined => checks?.map(({ name, state }) => ({ name, state }));
  return {
    async inspect(input) {
      const pr = await pull(input);
      return { published: await remote(input), closed: pr?.state === 'CLOSED', head: pr?.headRefOid, merged: pr?.mergeCommit?.oid };
    },
    async publish(input) {
      const { repo, wi, head, title } = input;
      const pr = await pull(input);
      if (pr && pr.state !== 'OPEN') throw new Error('Pull request is not open');
      if (await remote(input) !== head) await port.run(repo, 'git', ['push', 'origin', `${head}:refs/heads/${repo.branch}`]);
      if (pr) return pr.url;
      return (await port.run(repo, 'gh', ['pr', 'create', '--base', repo.target, '--head', repo.branch, '--title', title, '--body', wi])).trim();
    },
    async merge(input, signal): Promise<MergeResult> {
      const { repo, head, base } = input;
      const pr = await pull(input, signal);
      if (pr?.mergeCommit) return { commit: pr.mergeCommit.oid };
      if (!pr || pr.state !== 'OPEN' || pr.headRefOid !== head) throw new Error('Expected open pull request at verified head');
      const required = await requiredChecks(input, signal);
      const checks = required.length ? await waitForChecks(input, pr.number, required, signal) : undefined;
      await input.recheck?.();
      const target = await port.run(repo, 'git', ['ls-remote', 'origin', `refs/heads/${repo.target}`], signal);
      if (target.trim().split(/\s+/)[0] !== base) return { commit: null, ...(checks && { checks: listed(checks) }) };
      await port.run(repo, 'gh', ['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', head], signal);
      const commit = (await pull(input, signal))?.mergeCommit?.oid;
      if (!commit) throw new Error('Merge not visible yet');
      return { commit, ...(checks && { checks: listed(checks) }) };
    },
    record: port.record,
    async clean(input) {
      if (await remote(input) === input.head) await port.run(input.repo, 'git', ['push', 'origin', '--delete', input.repo.branch]);
    },
    async mark(repo, sha) {
      const listed = await port.run(repo, 'git', ['ls-remote', '--tags', 'origin', 'refs/tags/green/*']);
      // An annotated tag's `^{}` line names the commit; its own line names the tag object.
      const markers = [...listed.matchAll(/^(\w+)\trefs\/tags\/green\/(\d{8})-(\d+)(?:\^\{\})?$/gm)];
      if (markers.some(([, commit]) => commit === sha)) return;
      const today = new Date(now()).toISOString().slice(0, 10).replaceAll('-', '');
      const last = Math.max(0, ...markers.filter(([, , day]) => day === today).map(([, , , n]) => Number(n)));
      await port.run(repo, 'git', ['push', 'origin', `${sha}:refs/tags/green/${today}-${last + 1}`]);
    },
  };
}
