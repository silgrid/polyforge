import { automationAuthoringId, object as record } from '@polyforge/contract';
import type { Session } from './store.ts';

export type TryoutKey = { kind: 'agent' | 'skill'; id: string };

const tryoutIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export const agentAuthoringId = 'authoring';
export const skillAuthoringId = 'skill-authoring';
export const tryoutAgentId = 'tryout';

const draftAuthoringIds: ReadonlySet<string> = new Set([
  agentAuthoringId,
  skillAuthoringId,
  automationAuthoringId,
]);

export const internalAgentIds: ReadonlySet<string> = new Set([
  ...draftAuthoringIds,
  tryoutAgentId,
]);

export const validTryoutKey = (value: unknown): value is TryoutKey => {
  const key = record(value);
  return key !== undefined && Object.keys(key).length === 2
    && (key.kind === 'agent' || key.kind === 'skill')
    && typeof key.id === 'string' && tryoutIdPattern.test(key.id);
};

export const editsDraft = ({ agent }: Pick<Session, 'agent'>): boolean =>
  agent !== undefined && draftAuthoringIds.has(agent.id);

export const isTryout = ({ tryout }: Pick<Session, 'tryout'>): boolean => tryout !== undefined;

export const isInternalSession = (session: Pick<Session, 'agent' | 'tryout'>): boolean =>
  editsDraft(session) || isTryout(session);
