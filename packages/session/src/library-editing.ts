import { basename } from 'node:path';
import { automationAuthoringId, type LibraryEditingState } from '@polyforge/contract';
import { agentAuthoringId, skillAuthoringId } from './internal-session.ts';
import type { Session, SessionStore } from './store.ts';

export type LibraryEditKind = 'workflow' | 'agent' | 'skill' | 'automation';
export type LibraryEditTarget = { kind: LibraryEditKind; id: string };

function authoringKindOf(agentId: string | undefined): Exclude<LibraryEditKind, 'workflow'> | undefined {
  switch (agentId) {
    case agentAuthoringId:
      return 'agent';
    case skillAuthoringId:
      return 'skill';
    case automationAuthoringId:
      return 'automation';
    default:
      return undefined;
  }
}

export function libraryEditTarget(
  session: Pick<Session, 'kind' | 'workflow' | 'agent' | 'cwd'>,
): LibraryEditTarget | undefined {
  if (session.kind === 'workflow') {
    const id = session.workflow?.id;
    return id ? { kind: 'workflow', id } : undefined;
  }
  const kind = authoringKindOf(session.agent?.id);
  if (!kind) return undefined;
  const id = basename(session.cwd);
  return id ? { kind, id } : undefined;
}

export function libraryEditing(
  store: SessionStore,
  hostOf: (id: string) => { status(): { awaitingInput: boolean } } | undefined,
  running: (id: string) => boolean,
  kind: LibraryEditKind,
): Map<string, LibraryEditingState> {
  const states = new Map<string, LibraryEditingState>();
  for (const session of store.sessions.values()) {
    if (session.archived) continue;
    const target = libraryEditTarget(session);
    if (!target || target.kind !== kind) continue;
    const awaiting = hostOf(session.id)?.status().awaitingInput === true;
    const state: LibraryEditingState | undefined = awaiting ? 'awaiting' : running(session.id) ? 'running' : undefined;
    if (!state) continue;
    if (states.get(target.id) !== 'awaiting') states.set(target.id, state);
  }
  return states;
}

export function attachDraftEditing<T extends { id: string; editing?: LibraryEditingState }>(
  rows: readonly T[],
  states: ReadonlyMap<string, LibraryEditingState>,
): T[] {
  return rows.map(row => {
    const editing = states.get(row.id);
    if (!editing) return row;
    return { ...row, editing };
  });
}
