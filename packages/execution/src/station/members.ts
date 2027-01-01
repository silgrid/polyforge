import { canonicalAgentAddress, parseAddress, type QuotaWait, type RunMembers } from '@polyforge/contract';
import { butlerAddress, type DirectoryButler, type DirectoryContribution, type DirectoryExecution, type DirectoryMemberFile, type LocalAddress, type MemberMailboxPort } from '@polyforge/messaging';
import type { butlerSession } from '@polyforge/workflow/host';
import { returnedToDraft, type FixedPlace, type Members, type Run, type SessionPlace } from '../index.ts';
import type { Link } from './connect.ts';
import type { Connected } from './ticket-mail.ts';

function fixedIdOf(value: string): string | undefined {
  const parsed = parseAddress(value);
  if (parsed?.kind === 'agent' && parsed.domain === 'localhost' && !parsed.short) return parsed.id;
  if (value.startsWith('session:')) {
    const id = value.slice('session:'.length);
    try { canonicalAgentAddress(id); return id; } catch { return undefined; }
  }
}

export function memberMailboxPort(options: {
  ofSession(session: string): SessionPlace | undefined;
  ofFixed(id: string): FixedPlace | undefined;
  butlerSession(wi: string, project: string): string | undefined;
  logicalButler(project: string): LocalAddress;
}): MemberMailboxPort {
  return {
    fixedStep(session) {
      const place = options.ofSession(session);
      return place && `session:${place.fixed}`;
    },
    resolve(address) {
      const place = options.ofFixed(fixedIdOf(address) ?? '');
      if (!place) return undefined;
      const { wi, project, ended, step, session } = place;
      if (step !== undefined) return { kind: 'step', wi, session: session ? `session:${session}` : undefined };
      if (ended) return { kind: 'butler', wi };
      const butler = options.butlerSession(wi, project);
      return { kind: 'butler', wi, target: butler ? `session:${butler}` : options.logicalButler(project) };
    },
  };
}
export function directoryMembers(members: Members): DirectoryMemberFile | undefined {
  if (!Object.keys(members.agents).length && !members.butler) return undefined;
  return {
    agents: members.agents,
    ...(members.butler && { butler: members.butler }),
    woken: Object.fromEntries(Object.entries(members.woken).map(([step, woken]) => [step, { session: woken.session, live: woken.live }])),
  };
}

export function directoryExecution(run: Run, cell: string, workspacePath: string | undefined,
  members: Members): DirectoryExecution {
  const memberFile = directoryMembers(members);
  return {
    cell, project: run.lane.project, wi: run.wi, status: run.status, step: run.step, round: run.round,
    ...(run.session && { session: run.session }), ...(workspacePath && { workspace: workspacePath }),
    ...(memberFile && { members: memberFile }),
  };
}

export function directoryButler({ cell, project, generation, wi, sessionId, state, harness, model, cwd }: ReturnType<ReturnType<typeof butlerSession>['view']>): DirectoryButler {
  return { cell, project, generation, wi, ...(sessionId && { session: sessionId }), state, ...(harness && { harness }), ...(model && { model }), ...(cwd && { workspace: cwd }) };
}

export type QuotaSessions = { quotaUntil(id: string): number | undefined; heldMs(id: string): number };

export function runQuota(input: {
  run: Pick<Run, 'wi' | 'step' | 'session'>;
  woken: Members['woken'];
  butlerSession: string | undefined;
  heldMs: number;
  sessions: QuotaSessions;
}): NonNullable<RunMembers['quota']> {
  const { run, woken, butlerSession, heldMs, sessions } = input;
  const liveWoken = Object.entries(woken).flatMap(([step, { live, session }]) => live ? [{ step, session }] : []);
  const rows = [{ step: run.step, session: run.session }, ...liveWoken, { step: 'butler', session: butlerSession }];
  return Object.fromEntries(rows.flatMap(({ step, session = '' }) => {
    const until = sessions.quotaUntil(session);
    const held = session === run.session ? heldMs : sessions.heldMs(session);
    return until || held ? [[step, { ...(until && { until: new Date(until).toISOString() }), heldMs: held }]] : [];
  }));
}

export function quotaWaitOf(quota: NonNullable<RunMembers['quota']>): QuotaWait | undefined {
  return Object.entries(quota).flatMap(([step, { until }]) => until ? [{ step, until }] : [])[0];
}

export function ticketMembers({ c, station, guard, projects, workspace }: Link) {
  const { profile: hub } = c;
  const { sessions } = station;
  const mailbox = memberMailboxPort({
    ofSession: session => guard.placeOfSession(session),
    ofFixed: id => guard.placeOfFixed(id),
    butlerSession: (wi, project) => projects.rowFor(project, wi)?.view().sessionId,
    logicalButler: project => `butler:${hub}/${project}` as LocalAddress,
  });
  const quotaOf = (run: Run) => runQuota({
    run,
    woken: guard.members(run.wi).woken,
    butlerSession: projects.rowFor(run.lane.project, run.wi)?.view().sessionId,
    heldMs: guard.heldMs(run.wi),
    sessions,
  });
  const quotaWait = (run: Run) => quotaWaitOf(quotaOf(run));
  function directory(): DirectoryContribution {
    const plan = c.plan();
    const mappings = plan.workspaces().map(workspacePath => {
      const state = station.workspaceState?.(workspacePath);
      return { cell: hub, workspace: workspacePath, projects: plan.projectsOf(workspacePath) ?? [],
        ...((state === 'disabled' || station.disabled(workspacePath)) && { disabled: true }),
        ...(state === 'deleted' && { deleted: true }) };
    });
    const executions = guard.list().map(run => {
      let workspacePath: string | undefined;
      try { workspacePath = workspace(run.lane.project); } catch { workspacePath = undefined; }
      return directoryExecution(run, hub, workspacePath, guard.members(run.wi));
    });
    const butlers = [...projects.tickets.values()].flatMap(tickets => [...tickets.values()]).map(row => directoryButler(row.view()));
    return { cell: hub, mappings, executions, butlers };
  }
  function projectOf(id: string) {
    const session = sessions.store.sessions.get(id);
    if (session?.butler?.cell === hub) return session.butler.project;
    return (guard.placeOfSession(id) ?? guard.placeOfFixed(id))?.project;
  }
  return { mailbox, quotaOf, quotaWait, directory, projectOf };
}

export function officeButler(
  hubs: ReadonlyMap<string, Connected>,
  profile: string,
  wi: string,
): LocalAddress | 'ended' | undefined {
  const connection = hubs.get(profile);
  if (!connection) return undefined;
  const run = connection.guard.list().find(row => row.wi === wi);
  if (connection.claims?.sessionID(wi) === undefined) return run?.status === 'done' ? 'ended' : undefined;
  if (!run || returnedToDraft(run)) {
    const project = connection.claims.projectOf?.(wi);
    return project === undefined ? undefined : butlerAddress({ hub: profile, project });
  }
  const { butler } = connection.guard.members(wi);
  return run.status === 'done' || run.status === 'fail' ? 'ended' : butler ? `session:${butler}` : undefined;
}
