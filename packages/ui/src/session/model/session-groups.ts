import { harnessLabel } from '@polyforge/contract';
import type { Session, Workspace } from '@polyforge/contract';
import { filterSessions } from '../../kit/session-filter.ts';
import type { SessionFilter } from '../../kit/session-filter.ts';

export const removedWorkspaceLabel = '已注销';

/** The keys of the sidebar's groups: a workspace, a deleted workspace by its name, an uninitialized directory. */
export const workspaceKey = (path: string) => `w:${path}`;
export const deletedKey = (name: string) => `x:${name}`;
export const directoryKey = (cwd: string) => `d:${cwd}`;

export const directoryLabel = (path: string) => path.split(/[/\\]+/).filter(Boolean).at(-1) || path;

/** '' for 对话. */
export function groupKey(row: Session) {
  if (row.workspace) return workspaceKey(row.workspace);
  if (row.general) return '';
  return row.deletedWorkspace ? deletedKey(row.deletedWorkspace) : directoryKey(row.cwd);
}

export function groupLabel(row: Session, workspaces: readonly Workspace[]) {
  if (row.workspace) return workspaces.find(item => item.path === row.workspace)?.name ?? directoryLabel(row.workspace);
  if (row.general) return '对话';
  return row.deletedWorkspace ? `${row.deletedWorkspace}（${removedWorkspaceLabel}）` : directoryLabel(row.cwd);
}

// `lastMessageAt` is the creation time for a session without messages; a session this page created and the host has not
// listed yet is the newest. Ties keep the host's order.
const latest = (row: Session) => row.lastMessageAt ?? Number.MAX_SAFE_INTEGER;
const byLatest = (rows: readonly Session[]) => rows.toSorted((a, b) => latest(b) - latest(a));

type SessionGroupsInput = {
  /** Each placed: its `workspace`, `general` and `deletedWorkspace` are the host's or its rule's. */
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  filter: SessionFilter;
  /** Listed whatever `filter` says. */
  inUse: ReadonlySet<string>;
  /** The sidebar's search, trimmed and in lower case; '' for none. */
  term: string;
};

export function groupSessions({ sessions, workspaces, filter, inUse, term }: SessionGroupsInput) {
  // A disabled workspace (停用) and its sessions leave the sidebar and the pickers; a tab already open stays.
  const enabled = workspaces.filter(item => !item.disabled);
  const disabledPaths = new Set(workspaces.filter(item => item.disabled).map(item => item.path));
  const shown = (row: Session) => !row.workspace || !disabledPaths.has(row.workspace);
  const matches = (row: Session) => !term
    || `${row.title} ${row.cwd} ${groupLabel(row, workspaces)} ${harnessLabel(row.harness)}`.toLowerCase().includes(term);

  // An archived session leaves every group for the 已归档 list, before any filter.
  const current = sessions.filter(row => !row.archived);
  const { visible, filtered: filteredCount, aged: agedCount } = filterSessions(current, filter, inUse);
  const archived = sessions.filter(row => row.archived && shown(row));
  // One group per place (workspace, 对话, directory), as two places may share a name.
  const archivedGroups = [...Map.groupBy(archived.filter(matches), groupKey)]
    .map(([key, rows]) => ({ key, label: groupLabel(rows[0], workspaces), rows: byLatest(rows) }))
    .sort((a, b) => latest(b.rows[0]) - latest(a.rows[0]));

  const workspaceRows = new Map<string, Session[]>(enabled.map(item => [item.path, []]));
  const directoryRows = new Map<string, Session[]>();
  // 已注销的工作空间: one group per deleted workspace name.
  const deletedRows = new Map<string, Session[]>();
  const generalRows: Session[] = [];
  for (const row of byLatest(visible)) {
    if (!shown(row) || !matches(row)) continue;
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
  // A search shows only the groups it matches; otherwise every registered workspace is listed.
  const workspaceGroups = [...workspaceRows].filter(([, rows]) => !term || rows.length)
    .map(([path, rows]) => ({ path, rows, workspace: workspaces.find(item => item.path === path) }));

  return {
    /** What a session picker offers, unfiltered. */
    pickable: current.filter(shown),
    workspaceGroups, directoryRows, deletedRows, generalRows,
    groupKeys: [...workspaceGroups.map(group => workspaceKey(group.path)), ...[...directoryRows.keys()].map(directoryKey),
      ...[...deletedRows.keys()].map(deletedKey)],
    shownCount: [generalRows, ...directoryRows.values(), ...deletedRows.values(), ...workspaceGroups.map(group => group.rows)]
      .reduce((count, rows) => count + rows.length, 0),
    archivedGroups, archivedCount: archived.length, filteredCount, agedCount,
  };
}
