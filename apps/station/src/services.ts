import type { projectDrivers } from '@polyforge/execution';
import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, type Guard, type runTools } from '@polyforge/execution';
import { createDirectory, createMailbox, type DirectoryContribution, type MailNetwork, type Project } from '@polyforge/messaging';
import { sessions, useRefusal, type Harness, type SessionOptions, type TurnLimits } from '@polyforge/session/service';
import type { HarnessUse } from '@polyforge/contract';
import { defaultMaxConcurrentJobs } from '@polyforge/settings';
import { errorText, PfError } from '@polyforge/kernel';
import { bindEventSources } from './events.ts';

export const owner = { kind: 'user' } as const;
export interface Connected {
  guard: Guard;
  turnLimits(): TurnLimits;
  projects: ReturnType<typeof projectDrivers>;
  tools: ReturnType<typeof runTools>;
  activityRows(): import('@polyforge/contract/host').api.MachineLiveJob[];
  network(project: string): MailNetwork | undefined;
  projectOf(session: string, machine?: string): string | undefined;
  directory(): DirectoryContribution;
  reconcile(): Promise<void>;
  stop(): Promise<void>;
}

export function stationServices(options: SessionOptions, bus = createBus(), log: (line: string) => void = console.error, jobs = defaultMaxConcurrentJobs()) {
  const hubs = new Map<string, Connected>();
  const slots = new Slots({ job: jobs, task: jobs, heavy: 1 }, bus);
  function hub(profile: string) {
    const connected = hubs.get(profile);
    if (!connected) throw new PfError('DAEMON-404', `No serving connection for ${profile}`);
    return connected;
  }
  function projectOf(id: string, machine?: string): Project | undefined {
    for (const [hub, connection] of hubs) {
      const project = connection.projectOf(id, machine);
      if (project) return { hub, project };
    }
  }
  function limits(id: string) {
    for (const connection of hubs.values()) {
      if (connection.guard.list().some(run => run.session === id)) return connection.turnLimits();
    }
    return typeof options.limits === 'function' ? options.limits(id) : options.limits ?? {};
  }
  const service = sessions({ ...options, limits, publish(topic, kind, data) {
    bus.publish(topic, kind, data);
    const id = topic.slice('session/'.length);
    if (kind === 'session.row') return mailbox.sessionRow(id, data);
    for (const [profile, { guard, tools }] of hubs) {
      const run = guard.list().find(run => run.session === id);
      if (!run) continue;
      if (kind === 'step.ended') void tools.ended(id, String(data.cause ?? 'exit')).catch(error => log(errorText(error)));
      else bus.publish(topics.run(profile, run.wi), kind, { ...data, wi: run.wi });
      break;
    }
  } });
  const mailbox = createMailbox({ state: options.state, bus, projectOf,
    network: scope => hubs.get(scope.hub)?.network(scope.project),
    async deliver(input) {
      const result = await service.deliver(owner, input);
      return result === 'queued' || (typeof result === 'object' && result.accepted === false && result.deferred)
        ? 'queued' as const : undefined;
    },
    async admitMail({ address, message }) {
      if (!address.startsWith('session:')) return { outcome: 'failed', reason: 'not-a-session' };
      const id = address.slice('session:'.length);
      try {
        const result = await service.deliver(owner, { id, text: message.text, sendId: message.id,
          source: message.source === 'user' ? 'user' : 'agent' });
        if (result === 'queued' || (typeof result === 'object' && result.accepted === true)) return { outcome: 'accepted' };
        return { outcome: 'deferred', reason: typeof result === 'object' ? result.reason : 'deferred' };
      } catch (error) {
        const detail = error instanceof PfError ? error.detail : errorText(error);
        if (/not running|session-busy|lifecycle|换代/i.test(detail)) return { outcome: 'deferred', reason: detail };
        return { outcome: 'failed', reason: detail };
      }
    },
    async echoed({ address, message }) {
      if (!address.startsWith('session:')) return false;
      try {
        const page = service.history(owner, { id: address.slice('session:'.length), tail: 1000 });
        return page.rows.some(row => row.kind === 'message' && row.message.role === 'user' && row.message.requestId === message.id);
      } catch { return false; }
    },
    validateReply({ original, target }) {
      if (!target.startsWith('session:')) return;
      const id = target.slice('session:'.length);
      if (!service.store.sessions.has(id)) throw new PfError('CORE-404', 'Reply target instance not found.');
      if (original.dispatch?.session !== undefined && original.dispatch.session !== id) {
        throw new PfError('CORE-409', 'Reply target dispatch is stale.');
      }
      if (original.generation !== undefined && original.dispatch?.generation !== undefined && original.generation !== original.dispatch.generation) {
        throw new PfError('CORE-409', 'Reply target dispatch is stale.');
      }
    } });
  const workspaceState = (cwd: string): 'active' | 'disabled' | 'deleted' => {
    if (options.workspaces?.deletedAt(cwd)) return 'deleted';
    if (options.workspaces?.disabledAt(cwd)) return 'disabled';
    return 'active';
  };
  const directory = createDirectory(() => {
    const sessionRows = [...service.store.sessions.values()].map(session => {
      const workspace = options.workspaces?.of(session.cwd);
      const model = session.requested?.model;
      const state = workspaceState(session.cwd);
      return {
        id: session.id, harness: session.harness, cwd: session.cwd,
        ...(session.title && { title: session.title }),
        ...(session.archived && { archived: true }),
        inFlight: session.inFlight,
        ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
        ...(workspace && { workspace }),
        ...(workspace && { workspaceState: state }),
        ...(session.butler && { butler: session.butler }),
        ...(session.dispatch && { dispatch: session.dispatch }),
        ...(session.kind && { kind: session.kind }),
      };
    });
    const contributions = [...hubs.values()].map(connection => connection.directory());
    return {
      sessions: sessionRows,
      mappings: contributions.flatMap(contribution => contribution.mappings ?? []),
      executions: contributions.flatMap(contribution => contribution.executions ?? []),
      butlers: contributions.flatMap(contribution => contribution.butlers ?? []),
    };
  });
  const sources = bindEventSources(bus, { guard: profile => hub(profile).guard, slots, sessions: service, principal: owner });
  async function reconcile() {
    await Promise.all([...hubs.values()].map(connection => connection.reconcile().catch(error => log(errorText(error)))));
  }
  return { bus, sessions: service, slots, mailbox, directory, hub, hubs, sources, reconcile, log,
    disabled: (_cwd: string) => false, workspaceState, threshold: () => 600_000,
    available: async (harness: Harness, use: HarnessUse = 'butler') => {
      if (useRefusal(harness, use, options.facts)) return false;
      try { return await options.adapters[harness]?.available() ?? false; } catch { return false; }
    },
    handbook: undefined as ReturnType<typeof butlerPf>['handbook'] | undefined };
}
export type StationServices = ReturnType<typeof stationServices>;
