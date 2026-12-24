import { join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import { WrapType } from '@polyforge/memory';
import { handoffs } from './records.ts';
import { project as replayRun } from '../guard/index.ts';
import { fileEncodeCheck, EncodeCheckAt } from '../step/stepfollowup.ts';
import { wrapsUp } from '../station/completion.ts';
import { BatchAttr, LandingRecordAttr, KnownRedAttr, latestBatch, knownRedVerdict, type GateWorkItem } from '@polyforge/contract/host';
import { running } from './done.ts';
import { git } from './git.ts';
import { frozenLane } from './snapshot.ts';
import { text } from './scope.ts';
import type { Repo, ToolInputs, ToolOptions } from './index.ts';

type Project = {
  items: GateWorkItem[]; branch: string; repos: Repo[]; records?: Record<string, string[]>;
};
export type ProjectServices = {
  project?(project: string): Promise<Project>;
  attrs?(wi: string, patch: Record<string, unknown>, previous?: Record<string, unknown>): Promise<void>;
  followups?: Parameters<typeof fileEncodeCheck>[0] & Pick<AihubClient, 'searchMemories'>;
  wrapping?(wi: string): Promise<void>;
  workItem?(wi: string): Promise<{ attrs?: Record<string, unknown> | null }>;
};

async function wrapMemory(hub: Pick<AihubClient, 'searchMemories'>, project: string, wi: string, step: string) {
  type Entry = { id: string; work_item_id: string; writer_details?: { step: string } };
  let after: string | undefined;
  do {
    const raw = await hub.searchMemories({ project, type: WrapType, writerKind: 'step', sort: 'updated', after, limit: 200 });
    const page: { items: Entry[] | null; next_cursor?: string } = JSON.parse(String(raw));
    const memory = page.items?.find(m => m.work_item_id === wi && m.writer_details?.step === step);
    if (memory) return memory.id;
    after = page.next_cursor;
  } while (after);
}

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
    const latest = items.find(it => it.id === batch.batch)?.attrs?.[BatchAttr] as Record<string, unknown> | undefined;
    const reds = knownRedVerdict(items, branch, Date.now());
    return { ...batch, branch, new_red: latest?.new_red, reds, ok: batch.ok && reds.ok };
  }
  /** Registers a ticket's close-out; `unwritten`: the summary when nobody wrote one, which only the owner's wrap may go without. */
  async function register(wi: string, unwritten = '') {
    const run = options.guard.get(wi);
    if (running(options.guard, wi).length) throw new Error('Cannot wrap while a step or tool is running');
    const root = join(options.root, wi);
    const dir = join(root, 'artifacts');
    const last = handoffs(root).findLast(h => h.status === 'done');
    const handed = last !== undefined && (() => {
      let current: ReturnType<typeof replayRun> | undefined;
      let recorded = false;
      for (const entry of options.guard.ledger(wi)) {
        current = replayRun(wi, current, entry);
        const change = entry.change;
        if (change.kind === 'step.handed_off' && change.session === last.session &&
            current.step === last.step && current.round === last.round) recorded = true;
        else if (recorded && change.kind === 'step.started') return false;
      }
      return recorded;
    })();
    const wrapText = text(dir, 'wrap.md').trim();
    const summary = (wrapText || (handed ? last!.body.trim() : '')).slice(0, 2048) || unwritten;
    if (!summary || !options.attrs) throw new Error('Expected wrap summary and work item service');
    const report = JSON.parse(text(dir, 'wrap/wrap.json') || '{}');
    const patch: Record<string, unknown> = {};
    const lane = frozenLane(run.lane);
    const record = report[BatchAttr];
    if (record) {
      if (record.result === 'green') {
        const pins = Object.entries(record.main ?? {});
        if (!pins.length) throw new Error('Missing green batch commits');
        for (const [name, sha] of pins) {
          const repo = lane.repos.find(r => r.name === name);
          if (!repo || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(`Invalid green batch commit: ${name}`);
          const tags = await git(repo, 'tag', '--list', 'green/*', '--points-at', sha);
          if (!/^green\/\d{8}-\d+$/m.test(tags)) throw new Error(`Missing green marker for ${name}@${sha}`);
        }
      }
      patch[BatchAttr] = record;
    }
    const changes = options.guard.ledger(wi).map(e => e.change);
    const merged = changes.findLast(c => c.kind === 'tool.done' && c.tool === 'merge' && c.result);
    if (merged?.kind === 'tool.done') {
      const result = merged.result as { status: string; repos: { name: string; head: string; commit?: string }[] };
      if (result.status === 'merged') {
        const repos = result.repos.filter(r => r.commit).map(r => ({ repo: r.name, head: r.head, light_verified_head: r.head, merge_commit: r.commit }));
        const children = text(join(options.root, wi), 'runtime-state/children.json');
        patch[LandingRecordAttr] = { state: 'landed', repos,
          merge_commits: Object.fromEntries(repos.map(r => [r.repo, [{ sha: r.merge_commit, merge: true }]])),
          ...(children && { children: JSON.parse(children).children }) };
      }
    }
    const followups = new Set<string>();
    const checks = new Set<string>();
    const hub = options.followups;
    const items = report.followups ?? [];
    if (items.length && !hub) throw new Error('Follow-up service required');
    for (const item of items) {
      if (typeof item.title !== 'string' || !item.title.trim() || /[\n\r]/.test(item.title)) throw new Error('Invalid follow-up title');
    }
    await options.wrapping?.(wi);
    if (hub) {
      const existing = await hub.followups(run.lane.project, { state: 'all', source: wi });
      const entries = new Map((existing.followups ?? []).map(f => [f.id, f]));
      for (const item of items) {
        const { title, area, body, note, severity, recurs } = item;
        const { followup } = await hub.stepAddFollowup(wi, { title, area, body, step: run.step, note_id: note, severity, recurs });
        entries.set(followup.id, followup);
      }
      for (const f of entries.values()) {
        followups.add(f.id);
        if (f.state === 'unclaimed' && f.occurrences >= EncodeCheckAt) checks.add(await fileEncodeCheck(hub, run.lane.project, wi, f));
        else if (f.claim_slug) checks.add(f.claim_slug);
      }
    }
    const memory = hub && handed && last && await wrapMemory(hub, lane.project, wi, last.step);
    const closing = wrapsUp(lane.header.steps.at(-1)?.id ?? '', lane.header.steps);
    const conclusion = !closing && wrapText ? wrapText.slice(0, 2048)
      : handed && last ? last.body.trim().slice(0, 2048) : undefined;
    const result = { summary, followups: [...followups], encode_checks: [...checks],
      ...(conclusion !== undefined && { conclusion }), ...(memory && { memory }) };
    await options.attrs(wi, { ...patch, wrap_report: result });
    return result;
  }
  return { register, paths: { '/run/landings': landings, '/run/known-red': knownRed, '/run/release-object': releaseObject,
    '/run/wrap': ({ wi }: ToolInputs['/run/wrap']) => register(wi) } };
}
