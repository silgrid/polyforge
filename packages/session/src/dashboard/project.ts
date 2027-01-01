import { RunsScope } from '@polyforge/contract';
import { liaisonAgent } from '../liaison-agent.ts';
import type { ButlerSessionKey, Session } from '../store.ts';
import type { SessionChain } from './records.ts';

export type SessionProjectTarget = {
  id?: string;
  cwd?: string;
  agent?: { id?: string; project?: string };
  dispatch?: Session['dispatch'];
  butler?: Pick<ButlerSessionKey, 'cell' | 'project' | 'wi'>;
  step?: string;
  project?: string;
};

export type SessionProjectContext = {
  stepOf?(id: string): { hub: string; wi: string; run?: string; step?: string } | undefined;
  placeOf?(hub: string, wi: string): string | undefined;
  workspaceProjects?(cwd: string): readonly string[];
};

export function parsePair(value: string | undefined): { hub: string; wi: string } | undefined {
  if (!value) return undefined;
  const [hub, wi] = value.split('/');
  return hub && wi ? { hub, wi } : undefined;
}

export function sessionProject(target: SessionProjectTarget, context: SessionProjectContext = {}): string | undefined {
  if (target.agent?.id === liaisonAgent) return undefined;
  if (target.agent?.project) return target.agent.project;

  if (target.butler) {
    return target.butler.cell !== RunsScope.hub
      ? `${target.butler.cell}/${target.butler.project}`
      : context.placeOf?.(target.butler.cell, target.butler.wi);
  }

  if (target.dispatch === 'step' || target.step !== undefined) {
    const place = target.step ? parsePair(target.step) : target.id ? context.stepOf?.(target.id) : undefined;
    return place ? context.placeOf?.(place.hub, place.wi) : undefined;
  }

  if (target.project) return target.project;
  if (!target.cwd) return undefined;
  const bound = context.workspaceProjects?.(target.cwd) ?? [];
  return bound.length === 1 ? bound[0] : undefined;
}

export function chainProject(chain: SessionChain, context: SessionProjectContext = {}): string | undefined {
  const subject = chain.tail ?? chain.head;
  if (subject) {
    if (subject.dispatch === 'step') {
      const step = chain.turns.findLast(turn => turn.step)?.step;
      return sessionProject(step ? { ...subject, step } : subject, context);
    }
    return sessionProject(subject, context);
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
    context,
  );
}
