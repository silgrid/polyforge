import type { projectDrivers } from '@polyforge/execution';
import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, type Guard, type runTools } from '@polyforge/execution';
import { createMailbox, type MailNetwork, type Project } from '@polyforge/messaging';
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
    } });
  const sources = bindEventSources(bus, { guard: profile => hub(profile).guard, slots, sessions: service, principal: owner });
  async function reconcile() {
    await Promise.all([...hubs.values()].map(connection => connection.reconcile().catch(error => log(errorText(error)))));
  }
  return { bus, sessions: service, slots, mailbox, hub, hubs, sources, reconcile, log,
    disabled: (_cwd: string) => false, threshold: () => 600_000,
    available: async (harness: Harness, use: HarnessUse = 'butler') => {
      if (useRefusal(harness, use, options.facts)) return false;
      try { return await options.adapters[harness]?.available() ?? false; } catch { return false; }
    },
    handbook: undefined as ReturnType<typeof butlerPf>['handbook'] | undefined };
}
export type StationServices = ReturnType<typeof stationServices>;
