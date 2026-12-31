import { harnessLabel, RunsScope, type Harness, type UsageReply, type UsageRow } from '@polyforge/contract';
import { editsDraft } from '../agent-drafts.ts';
import type { SessionStore } from '../store.ts';
import { sessionProject, type SessionProjectContext } from './project.ts';
import { draftAgents, readSessionSnapshot, withSince, type RecordedTurn, type SessionChain, type SessionSnapshot } from './records.ts';
import { resolveAgent, sessionLabel } from './runs.ts';

export type DashboardUsageSource = SessionProjectContext & {
  state: string;
  store: Pick<SessionStore, 'sessions'>;
  agentName?(id: string): string | undefined;
};

type ChainMeta = {
  kind: UsageRow['kind'];
  agent?: UsageRow['agent'];
  project?: string;
  ticket?: { hub: string; wi: string };
};

function slotOf(boundaries: readonly number[], at: number): number {
  if (boundaries.length < 2 || at < boundaries[0]! || at >= boundaries[boundaries.length - 1]!) {
    return -1;
  }
  for (let i = 0; i < boundaries.length - 1; i++) {
    if (at < boundaries[i + 1]!) return i;
  }
  return -1;
}

function parsePair(raw: string | undefined): { hub: string; wi: string } | undefined {
  if (!raw) return undefined;
  const [hub, wi] = raw.split('/');
  return hub && wi ? { hub, wi } : undefined;
}

function resolveKind(chain: SessionChain): UsageRow['kind'] {
  const session = chain.tail ?? chain.head;
  if (session?.dispatch === 'step' || (!session && chain.turns.some(turn => turn.step))) return 'step';
  if (session?.kind === 'butler' || session?.butler || (!session && chain.turns.some(turn => turn.butler))) {
    return 'butler';
  }
  if (session?.kind === 'workflow' || (session && editsDraft(session))) return 'main';
  if (!session && chain.turns.some(turn => turn.workflow || (turn.agent !== undefined && draftAgents.has(turn.agent)))) {
    return 'main';
  }
  const isAgent = Boolean(
    session?.agent || session?.startedBy || session?.timer
    || chain.head?.startedBy
    || chain.turns.some(turn => turn.startedBy || turn.openedBy === 'timer' || (!session && turn.agent)),
  );
  return isAgent ? 'agent' : 'main';
}

function resolveTicket(
  chain: SessionChain,
  kind: UsageRow['kind'],
  source: DashboardUsageSource,
): { hub: string; wi: string } | undefined {
  const session = chain.tail ?? chain.head;
  if (kind === 'butler') {
    if (session?.butler) {
      return session.butler.cell !== RunsScope.hub
        ? { hub: session.butler.cell, wi: session.butler.wi }
        : undefined;
    }
    const parsed = parsePair(chain.turns.findLast(turn => turn.butler)?.butler);
    return parsed && parsed.hub !== RunsScope.hub ? parsed : undefined;
  }
  if (kind === 'step') {
    const live = session ? source.stepOf?.(session.id) : undefined;
    const place = live ?? parsePair(chain.turns.findLast(turn => turn.step)?.step);
    return place && place.hub !== RunsScope.hub ? place : undefined;
  }
  return undefined;
}

function resolveProject(chain: SessionChain, source: DashboardUsageSource): string | undefined {
  const subject = chain.tail ?? chain.head;
  if (subject) {
    if (subject.dispatch === 'step') {
      const step = chain.turns.findLast(turn => turn.step)?.step;
      return sessionProject(step ? { ...subject, step } : subject, source);
    }
    return sessionProject(subject, source);
  }
  const recorded = chain.turns.findLast(turn => turn.project || turn.step || turn.butler);
  if (!recorded) return undefined;
  const butler = parsePair(recorded.butler);
  return sessionProject(
    {
      agent: recorded.agent ? { id: recorded.agent } : undefined,
      project: recorded.project,
      step: recorded.step,
      ...(butler && butler.hub === RunsScope.hub
        ? { butler: { cell: butler.hub, project: RunsScope.project, wi: butler.wi } }
        : {}),
    },
    source,
  );
}

function describeChain(chain: SessionChain, source: DashboardUsageSource): ChainMeta {
  const kind = resolveKind(chain);
  const agent = kind === 'agent' ? resolveAgent(chain, source) : undefined;
  const project = resolveProject(chain, source);
  const ticket = resolveTicket(chain, kind, source);
  return { kind, agent, project, ticket };
}

function fallbackTitle(kind: UsageRow['kind'], harness: Harness): string {
  if (kind === 'step') return '工作流步骤';
  if (kind === 'butler') return '管家';
  if (kind === 'agent') return `临时开的 ${harnessLabel(harness)}`;
  return '新会话';
}

function createUsageRow(slot: number, chain: SessionChain, turn: RecordedTurn, meta: ChainMeta): UsageRow {
  return {
    slot,
    session: chain.tailId,
    title: sessionLabel(chain.tail, fallbackTitle(meta.kind, turn.harness)),
    harness: turn.harness,
    ...(turn.model ? { model: turn.model } : {}),
    ...(meta.agent ? { agent: meta.agent } : {}),
    kind: meta.kind,
    ...(meta.project ? { project: meta.project } : {}),
    ...(meta.ticket ? { hub: meta.ticket.hub, wi: meta.ticket.wi } : {}),
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...(!chain.tail ? { gone: true as const } : {}),
  };
}

export function dashboardUsage(
  source: DashboardUsageSource,
  boundaries: readonly number[],
  snapshot = readSessionSnapshot(source.state, source.store),
): UsageReply {
  const { records, chains } = snapshot;
  const rows: UsageRow[] = [];
  let silent = 0;

  for (const chain of chains.chains) {
    if (chain.turns.length === 0) continue;
    const grouped = new Map<string, UsageRow>();
    let meta: ChainMeta | undefined;

    for (const turn of chain.turns) {
      if (turn.end === undefined) continue;
      const slot = slotOf(boundaries, turn.end);
      if (slot < 0) continue;
      if (!turn.usage) {
        silent++;
        continue;
      }
      meta ??= describeChain(chain, source);
      const key = `${slot}\0${turn.harness}\0${turn.model ?? ''}`;
      let row = grouped.get(key);
      if (!row) {
        row = createUsageRow(slot, chain, turn, meta);
        grouped.set(key, row);
        rows.push(row);
      }
      row.turns++;
      row.input += turn.usage.input;
      row.output += turn.usage.output;
      row.cacheRead += turn.usage.cacheRead;
      row.cacheWrite += turn.usage.cacheWrite;
    }
  }

  rows.sort((a, b) => a.slot - b.slot
    || a.session.localeCompare(b.session)
    || a.harness.localeCompare(b.harness)
    || (a.model ?? '').localeCompare(b.model ?? ''));
  return withSince(records.since, { rows, silent });
}
