import { RunsScope } from '@polyforge/contract';
import { liaisonAgent } from '../agents.ts';
import type { ButlerSessionKey, Session } from '../store.ts';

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
  stepOf?(id: string): { hub: string; wi: string } | undefined;
  placeOf?(hub: string, wi: string): string | undefined;
  workspaceProjects?(cwd: string): readonly string[];
};

function parseStep(value: string): { hub: string; wi: string } | undefined {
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
    const place = target.step ? parseStep(target.step) : target.id ? context.stepOf?.(target.id) : undefined;
    return place ? context.placeOf?.(place.hub, place.wi) : undefined;
  }

  if (target.project) return target.project;
  if (!target.cwd) return undefined;
  const bound = context.workspaceProjects?.(target.cwd) ?? [];
  return bound.length === 1 ? bound[0] : undefined;
}
