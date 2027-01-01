import { harnessLabel } from '@polyforge/contract';
import type { Agent, Session, ShareOrigin, Workspace } from '@polyforge/contract';
import { filterSessions } from '../../kit/session-filter.ts';
import type { SessionFilter } from '../../kit/session-filter.ts';
import type { ActivityOf } from '../session-activity.ts';

export function heirOf(sessions: readonly Session[], id: string): string {
  const next = sessions.find(row => row.id === id)?.handedTo;
  return next ? heirOf(sessions, next) : id;
}

export function latestStretchOf(sessions: readonly Session[], row: Session): Session {
  const next = row.continued && sessions.find(({ id }) => id === row.handedTo);
  return next ? latestStretchOf(sessions, next) : row;
}

export function starterOf(sessions: readonly Session[], { startedBy }: Session): Session | undefined {
  const starter = startedBy && sessions.find(({ id }) => id === startedBy);
  return starter && !starter.archived && !starter.deletedWorkspace ? starter : undefined;
}

export const readOnly = ({ archived, run }: Session) => archived && !run;
export const stepStarter = ({ fromStep }: Session) => fromStep && (fromStep.step ? `由 ${fromStep.run} 的步骤 ${fromStep.step} 派出` : '派它的步骤已经不在了');

export const conversationHarnesses = (sessions: readonly Session[], row: Session) =>
  [...new Set([row, ...sessions.filter(other => latestStretchOf(sessions, other).id === row.id)].map(({ harness }) => harnessLabel(harness)))];

export const removedWorkspaceLabel = '已注销';

export const workspaceKey = (path: string) => `w:${path}`;
export const deletedKey = (name: string) => `x:${name}`;
export const directoryKey = (cwd: string) => `d:${cwd}`;
export const agentsKey = 'agents';
export const agentsLabel = '智能体';

export const directoryLabel = (path: string) => path.split(/[/\\]+/).filter(Boolean).at(-1) || path;

export function groupKey(row: Session) {
  if (row.agent && !row.deletedWorkspace) return agentsKey;
  if (row.workspace) return workspaceKey(row.workspace);
  if (row.general) return '';
  return row.deletedWorkspace ? deletedKey(row.deletedWorkspace) : directoryKey(row.cwd);
}

export function groupLabel(row: Session, workspaces: readonly Workspace[]) {
  if (row.workspace) return workspaces.find(item => item.path === row.workspace)?.name ?? directoryLabel(row.workspace);
  if (row.general) return '对话';
  return row.deletedWorkspace ? `${row.deletedWorkspace}（${removedWorkspaceLabel}）` : directoryLabel(row.cwd);
}

export const projectsIn = ({ bindings }: Workspace) =>
  bindings.flatMap(({ profile, projects }) => projects.map(name => ({ key: `${profile}/${name}`, name })));
export const projectName = (key: string) => key.slice(key.indexOf('/') + 1);
export function projectOf(row: Session, workspaces: readonly Workspace[]) {
  const bound = workspaces.filter(item => item.path === row.workspace).flatMap(projectsIn);
  return { key: row.agent?.project ?? (bound.length === 1 ? bound[0].key : undefined), several: bound.length > 1 };
}

export function workspaceProjectLabel(row: Session, workspaces: readonly Workspace[]) {
  const where = groupLabel(row, workspaces);
  if (row.general) return where;
  const { key, several } = projectOf(row, workspaces);
  if (!key || (row.onDuty && several)) return where;
  return `${where} · ${projectName(key)}`;
}

export function placeLabel(row: Session, workspaces: readonly Workspace[]) {
  if (!row.agent) return groupLabel(row, workspaces);
  if (row.onDuty) return [row.title !== row.agent.name && row.agent.name, groupLabel(row, workspaces)].filter(Boolean).join(' · ');
  const { key, several } = projectOf(row, workspaces);
  return [row.agent.name, several && key && projectName(key), !row.general && groupLabel(row, workspaces)].filter(Boolean).join(' · ');
}

const latest = (row: Session) => row.lastMessageAt ?? Number.MAX_SAFE_INTEGER;
export const byLatest = (rows: readonly Session[]) => rows.toSorted((a, b) => latest(b) - latest(a));

export const isPinned = (row: Session) => row.pinnedAt !== undefined && !row.archived && !row.deletedWorkspace && !row.onDuty;
const pinnedFirst = (rows: readonly Session[]) =>
  [...rows.filter(isPinned).sort((a, b) => a.pinnedAt! - b.pinnedAt!), ...rows.filter(row => !isPinned(row))];

export const recentAgentLimit = 8;
export const startedDoneLimit = 10;

export type StartedGroup = {
  id: string;
  live: Session[];
  done: Session[];
  total: number;
  running: number;
  awaiting: number;
};

export type AgentGroup = {
  id: string;
  name: string;
  builtin: boolean;
  origin?: ShareOrigin;
  onDuty: boolean;
  running: number;
  awaiting: boolean;
  duty: Session[];
  live: Session[];
  recent: Session[];
  recentTotal: number;
};

type AgentMeta = Pick<Agent, 'id' | 'name' | 'builtin' | 'onDuty' | 'origin'>;

const isLiveActivity = (state?: string) => state === 'awaiting' || state === 'running' || state === 'background';

function buildAgentGroups(
  rows: readonly Session[],
  workspaces: readonly Workspace[],
  shown: (row: Session) => boolean,
  agents?: readonly AgentMeta[],
  activity?: ActivityOf,
): AgentGroup[] {
  const byAgent = new Map(agents?.map(agent => [agent.id, agent]));
  const eligible = rows.filter(row =>
    row.agent && !row.blank && !row.continued && !row.archived && !row.deletedWorkspace && !row.fromStep && shown(row),
  );
  const grouped = Map.groupBy(eligible, row => row.agent!.id);
  const entries: { group: AgentGroup; latestAt: number }[] = [];
  for (const [id, members] of grouped) {
    const ordered = byLatest(members);
    const meta = byAgent.get(id);
    const name = meta?.name ?? ordered[0]!.agent!.name;
    const duty = ordered
      .filter(row => row.onDuty)
      .toSorted((a, b) => groupLabel(a, workspaces).localeCompare(groupLabel(b, workspaces)));
    const rest = ordered.filter(row => !row.onDuty);
    const live = rest
      .filter(row => isLiveActivity(activity?.(row.id)))
      .toSorted((a, b) => Number(activity?.(b.id) === 'awaiting') - Number(activity?.(a.id) === 'awaiting') || latest(b) - latest(a));
    const done = rest.filter(row => !isLiveActivity(activity?.(row.id)));
    const recent = pinnedFirst(done.slice(0, recentAgentLimit));
    const running = ordered.filter(row => isLiveActivity(activity?.(row.id))).length;
    const awaiting = ordered.some(row => activity?.(row.id) === 'awaiting');
    const onDuty = Boolean(meta?.onDuty || duty.length > 0);
    entries.push({
      latestAt: latest(ordered[0]!),
      group: {
        id,
        name,
        builtin: Boolean(meta?.builtin),
        ...(meta?.origin && { origin: meta.origin }),
        onDuty,
        running,
        awaiting,
        duty,
        live,
        recent,
        recentTotal: done.length,
      },
    });
  }
  return entries
    .sort((a, b) =>
      Number(b.group.onDuty) - Number(a.group.onDuty)
      || (a.group.onDuty ? a.group.name.localeCompare(b.group.name) : b.latestAt - a.latestAt)
      || a.group.name.localeCompare(b.group.name),
    )
    .map(entry => entry.group);
}

function buildStartedGroups(
  rows: readonly Session[],
  shown: (row: Session) => boolean,
  activity?: ActivityOf,
): Map<string, StartedGroup> {
  const byId = new Map(rows.map(row => [row.id, row]));
  const heirCache = new Map<string, string>();
  const heir = (id: string): string => {
    const cached = heirCache.get(id);
    if (cached) return cached;
    const next = byId.get(id)?.handedTo;
    const resolved = next ? heir(next) : id;
    heirCache.set(id, resolved);
    return resolved;
  };
  const byOwner = new Map<string, Map<string, Session>>();
  for (const row of rows) {
    if (!row.startedBy || row.fromStep) continue;
    const target = byId.get(heir(row.id));
    if (!target || target.blank || target.continued || target.archived || target.deletedWorkspace || target.fromStep || !shown(target)) {
      continue;
    }
    const ownerId = heir(row.startedBy);
    const owner = byId.get(ownerId);
    if (!owner || owner.archived || owner.deletedWorkspace) continue;
    let bucket = byOwner.get(ownerId);
    if (!bucket) {
      bucket = new Map();
      byOwner.set(ownerId, bucket);
    }
    bucket.set(target.id, target);
  }
  const groups = new Map<string, StartedGroup>();
  for (const [id, members] of byOwner) {
    const ordered = byLatest([...members.values()]);
    const live = ordered
      .filter(row => isLiveActivity(activity?.(row.id)))
      .toSorted((a, b) => Number(activity?.(b.id) === 'awaiting') - Number(activity?.(a.id) === 'awaiting') || latest(b) - latest(a));
    const done = ordered.filter(row => !isLiveActivity(activity?.(row.id)));
    const awaiting = live.filter(row => activity?.(row.id) === 'awaiting').length;
    groups.set(id, { id, live, done, total: live.length + done.length, running: live.length, awaiting });
  }
  return groups;
}

type SessionGroupsInput = {
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  filter: SessionFilter;
  inUse: ReadonlySet<string>;
  term: string;
  agents?: readonly AgentMeta[];
  activity?: ActivityOf;
};

export function groupSessions({ sessions: rows, workspaces, filter, inUse, term, agents, activity }: SessionGroupsInput) {
  const sessions = rows.filter(row => !row.blank && !row.continued && row.agent?.id !== 'liaison');
  const enabled = workspaces.filter(item => !item.disabled);
  const disabledPaths = new Set(workspaces.filter(item => item.disabled).map(item => item.path));
  const shown = (row: Session) => !row.workspace || !disabledPaths.has(row.workspace);
  const agentNames = new Map(agents?.map(agent => [agent.id, agent.name]));
  const projects = new Map(workspaces.map(item => [item.path, projectsIn(item).map(({ name }) => name).join(' ')]));
  const matches = (row: Session) => !term
    || `${row.title} ${row.cwd} ${placeLabel(row, workspaces)} ${row.agent ? agentNames.get(row.agent.id) ?? '' : ''} ${projects.get(row.workspace ?? '') ?? ''} ${harnessLabel(row.harness)}`.toLowerCase().includes(term);

  const pickable = sessions.filter(row => !row.archived && shown(row)), current = sessions.filter(row => !row.archived && !row.onDuty);
  const onDuty = pickable.filter(row => row.onDuty), dutyRows = onDuty.filter(matches).sort((a, b) =>
    a.agent!.name.localeCompare(b.agent!.name) || groupLabel(a, workspaces).localeCompare(groupLabel(b, workspaces)));
  const own = current.filter(row => !row.fromStep && !starterOf(sessions, row) && groupKey(row) !== agentsKey);
  const kept = [...own.filter(isPinned).map(row => row.id), ...current.flatMap(row => row.startedBy && inUse.has(row.id) ? row.startedBy : [])];
  const { visible, filtered: filteredCount, aged: agedCount } = filterSessions(own, filter, new Set([...inUse, ...kept]));
  const archived = sessions.filter(row => row.archived && shown(row));
  const archivedGroups = [...Map.groupBy(archived.filter(matches), groupKey)]
    .map(([key, rows]) => ({ key, label: key === agentsKey ? agentsLabel : groupLabel(rows[0], workspaces), rows: byLatest(rows) }))
    .sort((a, b) => latest(b.rows[0]) - latest(a.rows[0]));
  const agentGroups = buildAgentGroups(rows, workspaces, shown, agents, activity);
  const startedGroups = buildStartedGroups(rows, shown, activity);

  const workspaceRows = new Map<string, Session[]>(enabled.map(item => [item.path, []]));
  const directoryRows = new Map<string, Session[]>();
  const deletedRows = new Map<string, Session[]>();
  const generalRows: Session[] = [];
  const agentRows: Session[] = [];
  for (const row of byLatest(term ? [...new Set([...visible, ...current.filter(row => row.startedBy || groupKey(row) === agentsKey)])] : visible)) {
    if (!shown(row) || !matches(row)) continue;
    if (groupKey(row) === agentsKey) {
      agentRows.push(row);
      continue;
    }
    if (row.general) {
      generalRows.push(row);
      continue;
    }
    const rows = row.workspace ? workspaceRows : row.deletedWorkspace ? deletedRows : directoryRows;
    const key = row.workspace ?? row.deletedWorkspace ?? row.cwd;
    const group = rows.get(key);
    if (group) group.push(row);
    else rows.set(key, [row]);
  }
  const workspaceGroups = [...workspaceRows].filter(([, rows]) => !term || rows.length)
    .map(([path, rows]) => ({ path, rows: pinnedFirst(rows), workspace: workspaces.find(item => item.path === path) }));

  return {
    pickable, dutyRows, agentGroups, startedGroups,
    workspaceGroups, directoryRows: new Map([...directoryRows].map(([cwd, rows]) => [cwd, pinnedFirst(rows)])), deletedRows,
    generalRows: pinnedFirst(generalRows), agentRows: pinnedFirst(agentRows),
    groupKeys: [...workspaceGroups.map(group => workspaceKey(group.path)), ...[...directoryRows.keys()].map(directoryKey),
      ...[...deletedRows.keys()].map(deletedKey)],
    shownCount: [generalRows, agentRows, dutyRows, ...directoryRows.values(), ...deletedRows.values(), ...workspaceGroups.map(group => group.rows)]
      .reduce((count, rows) => count + rows.length, 0),
    archivedGroups, archivedCount: archived.length, filteredCount, agedCount,
  };
}
