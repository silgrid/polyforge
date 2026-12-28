import { canonicalAgentAddress, parseAddress, type QuotaWait, type RunMembers } from '@polyforge/contract';
import type { DirectoryContribution, DirectoryExecution, DirectoryMemberFile, LocalAddress, MemberMailboxPort } from '@polyforge/messaging';
import type { Guard, Members, Run } from '../index.ts';
import type { Link } from './connect.ts';

function fixedIdOf(value: string): string | undefined {
  const parsed = parseAddress(value);
  if (parsed?.kind === 'agent' && parsed.domain === 'localhost' && !parsed.short) return parsed.id;
  if (value.startsWith('session:')) {
    const id = value.slice('session:'.length);
    try { canonicalAgentAddress(id); return id; } catch { return undefined; }
  }
}

/** Maps fixed ticket member addresses to the mailbox that currently serves them. */
export function memberMailboxPort(options: {
  runs(): readonly Run[];
  members(wi: string): Members;
  startedStep?(wi: string, session: string): string | undefined;
  butlerSession(wi: string, project: string): string | undefined;
  logicalButler(project: string): LocalAddress;
}): MemberMailboxPort {
  const scan = (address: LocalAddress) => {
    const id = fixedIdOf(address);
    if (!id) return undefined;
    for (const run of options.runs()) {
      const members = options.members(run.wi);
      for (const [step, fixed] of Object.entries(members.agents)) {
        if (fixed !== id) continue;
        const session = run.step === step && run.session ? run.session : members.woken[step]?.session;
        return { kind: 'step' as const, wi: run.wi, session: session ? `session:${session}` as LocalAddress : undefined };
      }
      if (members.butler === id) {
        if (run.status === 'done' || run.status === 'fail') return { kind: 'butler' as const, wi: run.wi };
        const session = options.butlerSession(run.wi, run.lane.project);
        return { kind: 'butler' as const, wi: run.wi,
          target: session ? `session:${session}` as LocalAddress : options.logicalButler(run.lane.project) };
      }
    }
    return undefined;
  };
  return {
    fixedStep(session) {
      for (const run of options.runs()) {
        const members = options.members(run.wi);
        const started = options.startedStep?.(run.wi, session);
        if (started && members.agents[started]) return `session:${members.agents[started]}` as LocalAddress;
        if (run.session === session && members.agents[run.step]) return `session:${members.agents[run.step]}` as LocalAddress;
        for (const [step, woken] of Object.entries(members.woken)) {
          if (woken.session === session && members.agents[step]) return `session:${members.agents[step]}` as LocalAddress;
        }
      }
      return undefined;
    },
    resolve: scan,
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

/** id: a fixed member address, or a woken session recorded in a ticket's member file. */
export function projectOfMember(guard: Pick<Guard, 'list' | 'members'>, id: string): string | undefined {
  for (const run of guard.list()) {
    const members = guard.members(run.wi);
    if (members.butler === id || Object.values(members.agents).includes(id) ||
        Object.values(members.woken).some(woken => woken.session === id)) return run.lane.project;
  }
  return undefined;
}

export function ticketMembers({ c, station, guard, projects, workspace }: Link) {
  const { profile: hub } = c;
  const { sessions } = station;
  const mailbox = memberMailboxPort({
    runs: () => guard.list(),
    members: wi => guard.members(wi),
    startedStep: (wi, session) => {
      const change = guard.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === session)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: (wi, project) => projects.rowFor(project, wi)?.view().sessionId,
    logicalButler: project => `butler:${hub}/${project}` as LocalAddress,
  });
  /** The ticket's live steps, its current one first, and its butler that wait for an account's allowance or did. */
  function quotaOf(run: Run): NonNullable<RunMembers['quota']> {
    const woken = Object.entries(guard.members(run.wi).woken).flatMap(([step, { live, session }]) => live ? [{ step, session }] : []);
    const butler = { step: 'butler', session: projects.rowFor(run.lane.project, run.wi)?.view().sessionId };
    return Object.fromEntries([{ step: run.step, session: run.session }, ...woken, butler].flatMap(({ step, session = '' }) => {
      const until = sessions.quotaUntil(session), heldMs = session === run.session ? guard.heldMs(run.wi) : sessions.heldMs(session);
      return until || heldMs ? [[step, { ...(until && { until: new Date(until).toISOString() }), heldMs }]] : [];
    }));
  }
  const quotaWait = (run: Run): QuotaWait | undefined =>
    Object.entries(quotaOf(run)).flatMap(([step, { until }]) => until ? [{ step, until }] : [])[0];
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
    const butlerRows = [...projects.tickets.values()].flatMap(tickets => [...tickets.values()]);
    const butlers = butlerRows.map(row => {
      const view = row.view();
      return { cell: view.cell, project: view.project, generation: view.generation,
        wi: view.wi,
        ...(view.sessionId && { session: view.sessionId }), state: view.state,
        ...(view.harness && { harness: view.harness }), ...(view.model && { model: view.model }),
        ...(view.cwd && { workspace: view.cwd }) };
    });
    return { cell: hub, mappings, executions, butlers };
  }
  function projectOf(id: string) {
    const session = sessions.store.sessions.get(id);
    if (session?.butler?.cell === hub) return session.butler.project;
    for (const run of guard.list()) {
      if (run.session === id || guard.ledger(run.wi).some(({ change }) => change.kind === 'step.started' && change.session === id)) return run.lane.project;
    }
    const memberProject = projectOfMember(guard, id);
    if (memberProject) return memberProject;
    // A step works in a workspace that several connections or projects can share: only its ticket tells its project.
    if (session && !session.dispatch) return c.plan().projectsOf(c.plan().matchWorkspace(session.cwd))?.[0];
  }
  return { mailbox, quotaOf, quotaWait, directory, projectOf };
}
