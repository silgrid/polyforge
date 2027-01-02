import type { Claims, Identity } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { butlerAddress, type LocalAddress, type MailPrincipal, type Project } from '@polyforge/messaging';
import { localButlerContext, localSessionContext, localStepContext, localUserContext, type LocalActorContext } from '@polyforge/messaging/host';

export type LocalStationServices = {
  sessions: {
    store: {
      sessions: ReadonlyMap<string, {
        archived?: boolean;
        dispatch?: string;
        kind?: string;
        butler?: { cell: string; project: string; wi: string; generation: number };
      }>;
    };
    hosts: { has(id: string): boolean };
    refuseWorkflowStart(id: string): void;
  };
  cells(): ReadonlyMap<string, {
    guard: {
      list(): readonly { wi: string; status: string; lane: { project: string } }[];
      view?(session: string): { wi: string; step: string; round: number } | undefined;
    };
    memberMailbox?: { fixedStep?(session: string): LocalAddress | undefined };
    projects: { rowFor(project: string, wi: string): { view(): { sessionId?: string } } | undefined };
  }>;
};

export function scenarioLocalContext(scope: Project, caller: { kind: string; session?: string; step?: string; round?: number; wi?: string }): LocalActorContext {
  if (caller.kind === 'user' || caller.kind === 'device') return localUserContext(scope.hub);
  if (caller.kind === 'step') return { ...localStepContext({ session: caller.session ?? 'fixture', scope, wi: caller.wi ?? 'fixture', step: caller.step ?? 'work', round: caller.round ?? 1 }), fixture: true };
  if (caller.kind === 'butler') return { ...localButlerContext({ session: caller.session ?? 'fixture', scope, generation: 1, ...(caller.wi && { wi: caller.wi }) }), fixture: true };
  throw new PfError('AUTH-403', 'Local messages serve user, device, step and butler callers.');
}

export function stationSessionID(services: LocalStationServices, headers: Readonly<Record<string, string>>): string | undefined {
  const marker = (headers['x-pf-station-session'] ?? '').trim();
  if (marker === '') return undefined;
  const session = services.sessions.store.sessions.get(marker);
  if (!session || !services.sessions.hosts.has(marker) || session.dispatch === 'step' || session.kind === 'butler' || session.butler) {
    throw new PfError('AUTH-403', 'Invalid station session marker.');
  }
  return marker;
}

export function dispatcher(services: LocalStationServices, headers: Readonly<Record<string, string>>): string | undefined {
  const id = stationSessionID(services, headers);
  if (id !== undefined) services.sessions.refuseWorkflowStart(id);
  return id;
}

export function formalParty(scope: Project, kind: 'step' | 'butler', session?: string, wi?: string): { principal: MailPrincipal; address: LocalAddress; session?: string; wi?: string } {
  const principal: MailPrincipal = kind === 'step' ? { kind: 'step', session: session! } : { kind: 'butler', ...(wi && { wi }) };
  const address: LocalAddress = kind === 'step' ? `session:${session}` as LocalAddress : butlerAddress(scope);
  return { principal, address, ...(kind === 'step' ? { session } : {}), ...(kind === 'butler' && wi && { wi }) };
}

function stepClaims(services: LocalStationServices, claims: Claims): LocalActorContext {
  if (!claims.cell || !claims.project || !claims.wi || !claims.session || !claims.step) throw new PfError('AUTH-403', 'Step dispatch is incomplete.');
  const connection = services.cells().get(claims.cell);
  const run = connection?.guard.list().find(row => row.wi === claims.wi);
  const session = services.sessions.store.sessions.get(claims.session);
  const view = connection?.guard.view?.(claims.session);
  if (!connection || !run || !view || !session || session.archived || run.status !== 'active' ||
      run.lane.project !== claims.project || view.wi !== claims.wi || view.step !== claims.step) {
    throw new PfError('AUTH-403', 'Step dispatch is not active.');
  }
  const fixed = connection.memberMailbox?.fixedStep?.(claims.session);
  return localStepContext({
    session: claims.session, scope: { hub: claims.cell, project: claims.project }, cell: claims.cell,
    wi: claims.wi, step: view.step, round: view.round, dispatch: { step: view.step, round: view.round, session: claims.session },
    ...(fixed && { address: fixed }),
  });
}

function butlerClaims(services: LocalStationServices, claims: Claims): LocalActorContext {
  const { wi } = claims;
  if (!claims.cell || !claims.project || !claims.session || !wi) throw new PfError('AUTH-403', 'Butler dispatch is incomplete.');
  const connection = services.cells().get(claims.cell);
  const session = services.sessions.store.sessions.get(claims.session);
  const row = connection?.projects.rowFor(claims.project, wi);
  if (!connection || !session || !session.butler || !services.sessions.hosts.has(claims.session) ||
      session.butler.cell !== claims.cell || session.butler.project !== claims.project ||
      session.butler.wi !== wi ||
      session.butler.generation !== claims.spawnN || !row || row.view().sessionId !== claims.session) {
    throw new PfError('AUTH-403', 'Butler dispatch is not active.');
  }
  return localButlerContext({ session: claims.session, scope: { hub: claims.cell, project: claims.project }, generation: claims.spawnN, wi });
}

export function stationLocalContext(services: LocalStationServices, identity: Identity,
  headers: Readonly<Record<string, string>>): LocalActorContext {
  if (identity.kind === 'step') return stepClaims(services, identity.claims);
  if (identity.kind === 'butler') return butlerClaims(services, identity.claims);
  if (identity.kind !== 'user') throw new PfError('AUTH-403', 'Local operations do not serve this identity.');
  const marker = stationSessionID(services, headers);
  const cell = identity.profile || 'default';
  return { ...marker === undefined ? localUserContext(cell) : localSessionContext(marker, cell), ...(identity.profile && { profile: identity.profile }) };
}
