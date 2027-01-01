import {
  TICKET_ACTIONS,
  TICKET_LANE_FIELDS,
  type HereAction,
  type HereAutomation,
  type HereAgent,
  type HereProject,
  type HereRef,
  type HereSection,
  type HereTopic,
  type HostHere,
  type LaneActionMeta,
} from '@polyforge/contract';
import { answerJSON, type Identity, type RouteHandler } from '@polyforge/contract/host';
import { hereAutomations, hereTopicEvents } from '@polyforge/automation/host';
import { ticketOnly } from '@polyforge/execution';
import { compareNames, hubPlan, type HubEngine, type HubRegistry } from '@polyforge/hub/host';
import { errorText } from '@polyforge/kernel';
import { hereAgents, hereSkills, type AgentListenersSource } from '@polyforge/session/host';
import { candidates, indexOf, type IndexEntry } from '@polyforge/settings';
import { customWorkflowsDir, hereActions, hereWorkflows } from '@polyforge/workflow/host';
import type { StationServices } from '../services.ts';
import { harnessCell, type HarnessProvider } from './status.ts';

export interface HostHereView {
  registry: HubRegistry;
  hubOf(cell: unknown): HubEngine;
  harnesses: HarnessProvider;
  services: StationServices;
  listeners?: AgentListenersSource;
}

async function readSection<T>(read: () => Promise<T[]> | T[]): Promise<HereSection<T>> {
  try {
    return { items: await read() };
  } catch (error) {
    return { error: errorText(error) };
  }
}

function aggregateByProfile(entries: readonly IndexEntry[]): HereProject[] {
  const byProfile = new Map<string, string[]>();
  for (const entry of entries) {
    const list = byProfile.get(entry.profile) ?? [];
    for (const project of entry.projects) {
      if (!list.includes(project)) list.push(project);
    }
    byProfile.set(entry.profile, list);
  }
  return [...byProfile.entries()]
    .sort(([a], [b]) => compareNames(a, b))
    .map(([profile, projects]) => ({ profile, projects }));
}

function readProjects(h: HostHereView, identity: Identity, cwd: string): HereProject[] {
  const all: IndexEntry[] = [];
  for (const entry of h.registry.sorted()) {
    if (entry.hub === null) continue;
    all.push(...indexOf(entry.profile, hubPlan(h.registry.coreOf(entry.hub))));
  }
  const scoped = identity.kind === 'step' || identity.kind === 'task'
    ? all.filter(entry => entry.profile === identity.claims.cell)
    : all;
  const active = scoped.filter(entry => h.services.workspaceState(entry.workspace) === 'active');
  const inWorkspace = cwd !== ''
    && (h.services.workspaceOf(cwd) !== undefined || candidates(all, cwd).length > 0);
  if (inWorkspace) {
    return candidates(active, cwd).map(({ profile, projects }) => ({ profile, projects }));
  }
  return aggregateByProfile(active);
}

async function readHarnesses(h: HostHereView): Promise<string[]> {
  if (h.harnesses === null) return [];
  const def = h.hubOf(h.registry.resolve('default'));
  const statuses = await h.harnesses(harnessCell(def));
  return Object.entries(statuses)
    .filter(([, value]) => value?.found === true)
    .map(([name]) => name);
}

function runActionMeta(h: HostHereView): Readonly<Record<string, LaneActionMeta>> {
  try {
    return h.services.runs().guard.actionMeta();
  } catch {
    return {};
  }
}

async function readWorkflows(h: HostHereView) {
  const def = h.hubOf(h.registry.resolve('default'));
  const roots = {
    factory: def.cfg.workflowsDir,
    custom: customWorkflowsDir(def.cfg.hostDataDir),
  };
  const fields = { ...TICKET_LANE_FIELDS, actions: { ...TICKET_ACTIONS, ...runActionMeta(h) } };
  return hereWorkflows(roots, header => ticketOnly.needs(header), fields);
}

function addRef(map: Map<string, HereRef[]>, topic: string, ref: HereRef): void {
  const list = map.get(topic) ?? [];
  if (!list.some(item => item.id === ref.id)) list.push(ref);
  map.set(topic, list);
}

function sortRefs(refs: readonly HereRef[]): HereRef[] {
  return [...refs].sort((a, b) => compareNames(a.id, b.id));
}

function buildTopics(
  h: HostHereView,
  automations: HereSection<HereAutomation>,
  agents: HereSection<HereAgent>,
): HereTopic[] {
  const emitters = new Map<string, HereRef[]>();
  const listeners = new Map<string, HereRef[]>();
  if ('items' in automations) {
    for (const item of automations.items) {
      for (const topic of item.topics) addRef(emitters, topic, { id: item.id, name: item.name });
    }
  }
  if ('items' in agents) {
    for (const agent of agents.items) {
      for (const topic of agent.topics) addRef(listeners, topic, { id: agent.id, name: agent.name });
    }
  }
  const latest = hereTopicEvents(h.services.events);
  const names = new Set([...emitters.keys(), ...listeners.keys(), ...latest.keys()]);
  return [...names].sort(compareNames).map(name => ({
    name,
    emitters: sortRefs(emitters.get(name) ?? []),
    listeners: sortRefs(listeners.get(name) ?? []),
    ...(latest.has(name) && { lastEvent: latest.get(name)! }),
  }));
}

function readActions(h: HostHereView): HereAction[] {
  return hereActions([
    { scope: 'run', actions: runActionMeta(h) },
    { scope: 'ticket', actions: TICKET_ACTIONS },
  ]);
}

export async function buildHostHere(
  h: HostHereView,
  identity: Identity,
  cwd: string,
): Promise<HostHere> {
  const [projects, harnesses, agents, skills, workflows, actions, automations] = await Promise.all([
    readSection(() => readProjects(h, identity, cwd)),
    readSection(() => readHarnesses(h)),
    readSection(() => hereAgents(h.services.sessions.agents, h.listeners)),
    readSection(() => hereSkills(h.services.sessions.skills)),
    readSection(() => readWorkflows(h)),
    readSection(() => readActions(h)),
    readSection(() => hereAutomations(h.services.automations)),
  ]);
  const topics = await readSection(() => buildTopics(h, automations, agents));
  return { projects, harnesses, agents, skills, workflows, actions, automations, topics };
}

export function hostHereRoute(h: HostHereView): RouteHandler {
  return async req => {
    const cwd = new URLSearchParams(req.rawQuery).get('cwd') ?? '';
    const report = await buildHostHere(h, req.identity, cwd);
    return answerJSON(200, JSON.stringify(report));
  };
}
