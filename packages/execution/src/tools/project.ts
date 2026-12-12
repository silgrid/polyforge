import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileEncodeCheck, EncodeCheckAt } from '../step/stepfollowup.ts';
import { BatchAttr, KnownRedAttr, latestBatch, knownRedVerdict, type GateWorkItem } from '../workflow/releasegate.ts';
import { git } from './git.ts';
import { text } from './scope.ts';
import type { Repo, ToolInputs, ToolOptions } from './index.ts';

type Project = {
  items: GateWorkItem[]; branch: string; repos: Repo[]; records?: Record<string, string[]>;
};
export type ProjectServices = {
  project?(project: string): Promise<Project>;
  attrs?(wi: string, patch: Record<string, unknown>, previous?: Record<string, unknown>): Promise<void>;
  followups?: Parameters<typeof fileEncodeCheck>[0];
};

async function patterns(repo: Repo, to: string) {
  const path = '.polyforge/landings.conf';
  if (!await git(repo, 'ls-tree', to, '--', path)) return [];
  const result: RegExp[] = [];
  for (const line of (await git(repo, 'show', `${to}:${path}`)).split('\n').map(l => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    const value = /^ref\s*=\s*(.*)/.exec(line)?.[1];
    if (!value || new RegExp(`(?:${value})|`).exec('')!.length !== 2) throw new Error('landings.conf: expected ref with one group');
    result.push(new RegExp(value, 'g'));
  }
  return result;
}
async function history(repo: Repo, input: ToolInputs['/run/landings'], records: Record<string, string[]>) {
  const { project, from, to = `origin/${repo.target}` } = input;
  const qualified = new RegExp(`(?<![\\w.-])${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#(\\d+)\\b`, 'g');
  const refs = await patterns(repo, to);
  const entries = await git(repo, 'log', '--first-parent', '--reverse', '--format=%H%x1f%an%x1f%ae%x1f%B%x1e', from ? `${from}..${to}` : to);
  return entries.split('\x1e').filter(e => e.trim()).map(e => {
    const [sha, name, email, body] = e.trim().split('\x1f');
    const subject = body.split('\n')[0];
    const named = records[sha];
    const matches = [...body.matchAll(qualified), ...refs.flatMap(r => [...subject.matchAll(r)])];
    const tickets = named?.length ? named : [...new Set(matches.filter(m => m[1]).map(m => `${project}#${Number(m[1])}`))];
    return { sha, subject, tickets, repo: repo.name, how: named?.length ? 'record' : tickets.length ? 'message' : 'none',
      ...(!tickets.length && { unticketed: true, author: { name, email } }) };
  });
}

export function projectTools(options: ToolOptions) {
  function read(project: string) {
    if (!options.project || !project) throw new Error('Project required');
    return options.project(project);
  }
  async function landings(input: ToolInputs['/run/landings']) {
    const { repos, records = {} } = await read(input.project);
    const landings = (await Promise.all(repos.map(repo => history(repo, input, records)))).flat();
    const count = new Set(landings.map(l => l.tickets.length ? l.tickets.toSorted().join(',') : l.repo + ':' + l.sha)).size;
    return { count, landings };
  }
  async function knownRed({ project, action = 'list', data }: ToolInputs['/run/known-red']) {
    const { branch, items } = await read(project);
    const active = items.flatMap(it => {
      const record = it.attrs?.[KnownRedAttr] as Record<string, unknown> | undefined;
      return record?.branch === branch && ['open', 'waived'].includes(String(record.state)) ? [{ wi: it.id, ...record }] : [];
    });
    if (action === 'list') return active;
    const ticket = items.find(it => it.id === data?.wi || (it.slug && it.slug === data?.wi));
    if (!ticket || !data || !options.attrs) throw new Error('Expected a known-red fix ticket');
    const old = ticket.attrs?.[KnownRedAttr] as Record<string, unknown> | undefined;
    const now = new Date().toISOString();
    let next: Record<string, unknown>;
    if (action === 'open') {
      if (old) {
        if (old.branch !== branch || old.batch !== data.batch) throw new Error('Fix ticket already carries a red');
        return active;
      }
      const { wi: _, ...body } = data;
      if (!Array.isArray(data.tests) || !data.tests.length || !data.batch || !['l2', 'l3'].includes(String(data.source))) throw new Error('Invalid known red');
      next = { ...body, branch, state: 'open', first_seen: now };
    } else {
      if (action !== 'close' || old?.branch !== branch || !['fixed', 'not_fixed'].includes(String(data.state)) || !data.batch) throw new Error('Invalid known red settlement');
      if (old.state === data.state) return active;
      if (!['open', 'waived'].includes(String(old.state))) throw new Error('Already settled');
      next = { ...old, state: data.state, settled: { state: data.state, at: now, batch: data.batch } };
    }
    await options.attrs(ticket.id, { [KnownRedAttr]: next }, { [KnownRedAttr]: old ?? null });
    return [{ wi: ticket.id, ...next }];
  }
  async function releaseObject({ project }: ToolInputs['/run/release-object']) {
    const { items, branch } = await read(project);
    const batch = latestBatch(items, branch);
    const latest = items.map(it => it.attrs?.[BatchAttr] as Record<string, unknown> | undefined)
      .filter(b => b?.branch === branch && b.result !== 'empty' && b.closed_at)
      .sort((a, b) => Date.parse(String(b!.closed_at)) - Date.parse(String(a!.closed_at)))[0];
    const reds = knownRedVerdict(items, branch, Date.now());
    return { ...batch, branch, new_red: latest?.new_red, reds, ok: batch.ok && reds.ok };
  }
  async function wrap({ wi }: ToolInputs['/run/wrap']) {
    const run = options.guard.get(wi);
    const dir = join(options.root, wi, 'artifacts');
    const summary = readFileSync(join(dir, 'wrap.md'), 'utf8').trim().slice(0, 2048);
    if (!summary || !options.attrs) throw new Error('Expected wrap summary and work item service');
    const report = JSON.parse(text(dir, 'wrap/wrap.json') || '{}');
    const followups = new Set<string>();
    const checks = new Set<string>();
    const hub = options.followups;
    if (report.followups?.length && !hub) throw new Error('Follow-up service required');
    if (hub) {
      const existing = await hub.followups(run.lane.project, { state: 'all', source: wi });
      const entries = new Map((existing.followups ?? []).map(f => [f.id, f]));
      for (const item of report.followups ?? []) {
        const { title, area, body, note, severity, recurs } = item;
        if (typeof title !== 'string' || !title.trim() || /[\n\r]/.test(title)) throw new Error('Invalid follow-up title');
        const { followup } = await hub.stepAddFollowup(wi, { title, area, body, step: run.step, note_id: note, severity, recurs });
        entries.set(followup.id, followup);
      }
      for (const f of entries.values()) {
        followups.add(f.id);
        if (f.state === 'unclaimed' && f.occurrences >= EncodeCheckAt) checks.add(await fileEncodeCheck(hub, run.lane.project, wi, f));
        else if (f.claim_slug) checks.add(f.claim_slug);
      }
    }
    const result = { summary, followups: [...followups], encode_checks: [...checks] };
    await options.attrs(wi, { wrap_report: result });
    return result;
  }
  return { '/run/landings': landings, '/run/known-red': knownRed, '/run/release-object': releaseObject, '/run/wrap': wrap };
}
