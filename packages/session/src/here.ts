import type {
  AgentListeners,
  AgentModel,
  AgentTimers,
  HereAgent,
  HereAgentModel,
  HereAgentTimer,
  HereSkill,
  HereSource,
} from '@polyforge/contract';
import { mask } from '@polyforge/kernel';
import { liaisonAgent } from './agents.ts';
import type { Sessions } from './service/index.ts';

export type AgentListenersSource = () => Readonly<Record<string, AgentListeners>>;

function formatAgentModel(item: AgentModel): HereAgentModel {
  const model = item.model
    ? (item.model.provider ? `${item.model.provider}/${item.model.id}` : item.model.id)
    : undefined;
  return {
    harness: item.harness,
    ...(model && { model }),
    ...(item.effort && { effort: item.effort }),
  };
}

function timerSchedulesOf(entry: AgentTimers | undefined): HereAgentTimer[] {
  if (!entry?.on) return [];
  return entry.timers.map(({ at, zone, days, every, paused }) => ({
    at,
    zone,
    ...(days && { days: [...days] }),
    ...(every !== undefined && { every }),
    ...(paused && { paused }),
  }));
}

function listeningTopicsOf(entry: AgentListeners | undefined): string[] {
  if (!entry?.on) return [];
  const topics = new Set<string>();
  for (const listener of entry.listeners) {
    if (!listener.paused && listener.topic) topics.add(listener.topic);
  }
  return [...topics].sort();
}

function sourceOf(builtin: boolean, origin: unknown): HereSource {
  if (builtin) return 'builtin';
  if (origin) return 'aihub';
  return 'custom';
}

export function hereAgents(
  agents: Pick<Sessions['agents'], 'read'>,
  listeners: AgentListenersSource = () => ({}),
): HereAgent[] {
  const reply = agents.read();
  const allListeners = listeners();
  return reply.agents.map(agent => ({
    id: agent.id,
    name: agent.name,
    note: mask(agent.note),
    source: sourceOf(agent.builtin, agent.origin),
    callable: agent.callable === true,
    onDuty: agent.onDuty === true,
    ...(agent.id === liaisonAgent && { liaison: true as const }),
    models: (agent.models ?? []).map(formatAgentModel),
    ...(agent.access && { access: agent.access }),
    timers: timerSchedulesOf(reply.timers?.[agent.id]),
    topics: listeningTopicsOf(allListeners[agent.id]),
  }));
}

export function hereSkills(skills: Pick<Sessions['skills'], 'read'>): HereSkill[] {
  return skills.read().skills.map(skill => ({
    id: skill.id,
    name: skill.name,
    note: mask(skill.note),
    when: mask(skill.when),
    source: sourceOf(skill.builtin, skill.origin),
    readonly: Boolean(skill.fixed),
  }));
}
