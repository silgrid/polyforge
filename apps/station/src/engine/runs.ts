import { join } from 'node:path';
import { isRunID, RunsScope } from '@polyforge/contract';
import { answerJSON, type Identity, type RouteHandler } from '@polyforge/contract/host';
import { topics } from '@polyforge/events';
import { butlerPick, directoryButler, directoryExecution, memberMailboxPort, namedCandidate, programOf, runAddressBook, sessionStepParts,
  ticketOnly, type ToolOptions } from '@polyforge/execution';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { butlerAddress } from '@polyforge/messaging';
import { reapOrphans } from '@polyforge/session/host';
import { configFile } from '@polyforge/settings';
import { customWorkflowsDir, runDir, runOpen, workflow, workflowRuns } from '@polyforge/workflow/host';
import { CapsulesDir, registeredWorkspacePaths } from '@polyforge/workspace';
import { record } from '../http.ts';
import { dispatcher } from '../local.ts';
import type { RunsCell, StationServices } from '../services.ts';
import type { EngineOptions } from './host.ts';

type Opening = { name: unknown; cwd: string; text?: unknown; params?: unknown; opener?: string };

const { hub, project } = RunsScope;

export function assembleRuns(services: StationServices, tokens: TokenRegistry, cell: () => HubEngine, { env }: Pick<EngineOptions, 'env'>): RunsCell {
  const { bus, sessions, slots, mailbox, log } = services;
  const { hostDataDir, workflowsDir, harnessRoot, dataDir, operatorAgentDir, operatorAgentDirExplicit, socketPath, configPath, supervision } = cell().cfg;
  const { silenceWindowMs, toolWindowMs, modelErrorGraceMs } = supervision;
  const root = join(hostDataDir, 'runs'), daemonID = `${hub}:${hostDataDir}`, file = configFile(configPath), live = () => cell().live;
  const programs = { base: env, commandPath: () => cell().core.commandPath, secrets: () => [cell().core.effectiveKey], daemonID };
  const { lanes, runHandbook, stepHeader } = workflow({ factory: workflowsDir, custom: customWorkflowsDir(hostDataDir) });
  const runs: ReturnType<typeof workflowRuns> = workflowRuns({ root, bus, sessions: sessions as typeof sessions & NonNullable<ToolOptions['sessions']>, slots, mailbox, lanes, log, elsewhere: ticketOnly,
    deadlineCause: sessions.deadlineCause, heldMs: sessions.heldMs, sessionMessages: id => sessions.store.history(id, Infinity).messages,
    sessionHarness: id => sessions.store.sessions.get(id)?.harness, stepTimeoutMs: () => Number(live().getStepTimeout()) / 1e6,
    changed(run) {
      if (!runOpen(run)) void mailbox.expireTicket(RunsScope, run.wi).catch(error => log(errorText(error)));
      services.recheckTicket(hub, run.wi);
      bus.publish(topics.wi(hub, project), 'run.changed', { wi: run.wi });
    },
    home: workspace => join(workspace, CapsulesDir), reap: wi => reapOrphans({ wi, daemonID }),
    waitsFor: services.waitsFor, stopStarted: services.stopStarted,
    memberFailed: failure => { bus.publish(topics.run(hub, failure.wi), 'member.failed', failure); },
    dispatch(wi, step) {
      const token = tokens.mint({ kind: 'step', cell: hub, project, wi, step, round: 0, spawnN: runs.guard.get(wi).seq });
      return { language: live().getAgentLanguage(), stationPath: env.PATH, commandPath: cell().core.commandPath,
        stepAgent: { harnessRoot: harnessRoot || dataDir, operatorAgentDir, operatorAgentDirExplicit },
        env: { PF_DAEMON_ID: daemonID, PF_DAEMON_SOCKET: socketPath, PF_STEP_TOKEN: token, PF_STATION_WORKSPACES: JSON.stringify(registeredWorkspacePaths(file)),
          ...(env.POLYFORGE_CONFIG_DIR && { POLYFORGE_CONFIG_DIR: env.POLYFORGE_CONFIG_DIR }), ...(toolWindowMs > 0 && { PF_TOOL_WINDOW_MS: String(toolWindowMs) }) },
        bind: id => tokens.bindSession(token, id), revoke: () => tokens.revoke(token) };
    },
    tell: ({ id, from, to, wi, text }) => mailbox.tell(`session:${to}`, { id, from: `session:${from}`, text, workItem: wi }),
    steps: { ...sessionStepParts(run => String(run.lane.workspace)), candidate: (_, __, explicit) => namedCandidate(explicit ?? live().getDefaultModels()[0]),
      program: async ({ wi, lane }) => ({ workspace: String(lane.workspace), env: await programOf(programs, wi, runDir(root, wi)) }),
      background: async ({ wi }) => [runAddressBook(runs.guard, root, wi, '执行者'), await stepHeader('run-step.md')] },
    executor: { handbook: runHandbook, threshold: () => services.threshold(), preface: wi => runAddressBook(runs.guard, root, wi, '执行者'),
      select: cwd => butlerPick(services, cwd, live().getDefaultModels()),
      pass(wi, generation) {
        const token = tokens.mint({ kind: 'butler', cell: hub, project, wi, step: '', spawnN: generation, round: 0 });
        return { env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: socketPath }, bind: id => tokens.bindSession(token, id), revoke: () => tokens.revoke(token) };
      } },
  });
  const { guard, rows } = runs;
  return { ...runs, tools: runs.life, projects: { rowFor: (_: string, wi: string) => rows.get(wi) },
    memberMailbox: memberMailboxPort({ ofSession: id => guard.placeOfSession(id), ofFixed: id => guard.placeOfFixed(id),
      butlerSession: wi => rows.get(wi)?.view().sessionId, logicalButler: () => butlerAddress(RunsScope) }),
    turnLimits: () => ({ silenceWindowMs, toolWindowMs, modelErrorGraceMs, stepTimeoutMs: 0, stallWindowMs: Number(live().getStallWindow()) / 1e6 || undefined }),
    projectOf: (id: string) => sessions.store.sessions.get(id)?.butler?.cell === hub || guard.placeOfSession(id) || guard.placeOfFixed(id) ? project : undefined,
    directory: () => ({ cell: hub, executions: guard.list().map(run => directoryExecution(run, hub, String(run.lane.workspace), guard.members(run.wi))),
      butlers: [...rows.values()].map(row => directoryButler(row.view())) }),
    admission() { if (slots.snapshot().paused) throw new PfError('DAEMON-409', 'Host is paused'); },
  };
}

export function openRun(services: StationServices, { name, cwd, text, params, opener }: Opening) {
  const workspace = services.workspaceOf(cwd), runs = services.runs();
  if (!workspace || services.workspaceState(workspace) !== 'active') throw new PfError('CORE-409', '工作流要在启用的工作空间里开。');
  runs.admission();
  return runs.start({ name: String(name), workspace, opener, ...(typeof text === 'string' && text.trim() && { text }), params: params as Record<string, string> | undefined });
}

export function continueRun(services: StationServices, id: string, { text, opener }: Pick<Opening, 'text' | 'opener'>) {
  const runs = services.runs();
  runs.admission();
  return runs.goOn(id, { opener, ...(typeof text === 'string' && text.trim() && { note: text }) });
}

export function runsAside(services: StationServices) {
  return (identity: Identity, body: Uint8Array): RouteHandler | undefined => {
    const own = identity.kind !== 'user' && identity.claims.cell === hub;
    let input: Record<string, unknown> | undefined;
    try { input = record(JSON.parse(Buffer.from(body).toString())); } catch {}
    if (!own && !isRunID(input?.wi)) return undefined;
    return async ({ path, signal, headers }) => {
      const runs = services.runs(), handler = runs.paths.find(known => known === path);
      if (!handler) throw new PfError('DAEMON-409', '这是票的动作，没有票的运行用不了。');
      if (identity.kind === 'user') dispatcher(services, headers);
      else if (!own) throw new PfError('AUTH-403', 'Wrong work item');
      if (handler === '/agent/start') runs.admission();
      const principal = identity.kind === 'user' ? { kind: 'user' as const } : { kind: identity.kind, wi: identity.claims.wi, session: identity.claims.session };
      return answerJSON(200, JSON.stringify(await runs.call(principal, handler, input as never, signal) ?? {}));
    };
  };
}
