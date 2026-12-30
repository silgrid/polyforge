import { agyChildren, agyLetters, agyRole } from '../agy-background.ts';
import type { AcpAgents } from './acp.ts';

type Status = 'running' | 'completed' | 'failed' | 'stopped';
type Agent = { toolCallId: string; name: string; status: Status; toolCount: number; startedAt?: number; agentId?: string; result?: string };

const lookMs = 1_000;

export function agyAgents(sessionId: string, emit: (event: Record<string, unknown>) => void): AcpAgents {
  const cards = new Map<string, Agent>(), children = new Map<string, Agent>(), owners = new Map<string, Pick<Agent, 'name'> | undefined>();
  const live = new Map<Agent, number>(), read = new Set<string>(), taken = new Set<string>();
  let since: number | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;

  function card(toolCallId: string, role: string): Agent {
    let agent = cards.get(toolCallId);
    if (agent) return agent;
    let name = role;
    for (let at = 2; taken.has(name); at++) name = `${role} ${at}`;
    taken.add(name);
    agent = { toolCallId, name, status: 'stopped', toolCount: 0 };
    cards.set(toolCallId, agent);
    return agent;
  }

  function show(agent: Agent, change: Partial<Agent>, record = true): void {
    const { toolCallId, name, ...run } = Object.assign(agent, change);
    emit({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { ...run, tools: [], background: true }, record });
    if (run.agentId) emit({ type: 'background_task', taskId: run.agentId, kind: 'agent', label: name, status: run.status, startedAt: run.startedAt, toolCallId, detail: 'transcript' });
  }

  function join(agent: Agent, from = Date.now()): void {
    if (!live.has(agent)) {
      agent.result = undefined;
      live.set(agent, from);
    }
    watch ??= setInterval(look, lookMs).unref();
  }

  function claim(): void {
    const found = agyChildren(sessionId).filter(id => !children.has(id)).flatMap(id => agyLetters(id).filter(({ call }) => call).slice(0, 1).map(letter => ({ id, ...letter })));
    for (const { id, call } of found.sort((a, b) => a.at - b.at)) {
      const agent = card(call!.id, call!.role);
      children.set(id, agent);
      agent.agentId = id;
      if (live.has(agent)) show(agent, {});
    }
  }

  function claimBelow(): void {
    const above = [...children];
    for (const [parent, agent] of above) for (const id of agyChildren(parent)) if (!children.has(id)) {
      children.set(id, agent);
      above.push([id, agent]);
    }
  }

  function look(): void {
    const waiting = [...live.keys()].some(({ agentId }) => !agentId);
    if (waiting) claim();
    for (const { name, sender, at, content } of agyLetters(sessionId, read)) {
      const refused = sender === 'system' ? /^Subagent "([^"]+)" has been explicitly canceled/.exec(content)?.[1] : undefined;
      const about = refused ?? sender, agent = children.get(about);
      if (!agent && waiting && at >= since! && about !== 'system' && !about.includes('/')) continue;
      read.add(name);
      if (agent?.agentId !== about || at < (live.get(agent) ?? Infinity)) continue;
      show(agent, refused ? { status: 'stopped' } : { status: 'completed', result: content });
    }
  }

  return {
    begin() { since = Date.now(); },
    called({ name, toolCallId, rawInput }) {
      if (since === undefined || (name !== 'invoke_subagent' && name !== 'send_message')) return;
      claim();
      const { Recipient, Prompt, TypeName } = (rawInput ?? {}) as Record<string, string>;
      if (name === 'send_message') {
        const woken = children.get(Recipient!);
        if (woken && woken.agentId === Recipient) join(woken);
        return;
      }
      const agent = card(toolCallId as string, agyRole(rawInput));
      join(agent, since);
      return { args: { description: agent.name, prompt: Prompt, subagent_type: TypeName }, show: () => show(agent, { status: 'running', startedAt: Date.now() }) };
    },
    failed(id) {
      const agent = cards.get(id);
      if (agent && live.has(agent)) show(agent, { status: 'failed' });
    },
    takeCall(id, begins, name) {
      if (since === undefined && name === 'invoke_subagent' && !owners.has(id)) owners.set(id, { name });
      if (owners.has(id)) return owners.get(id)?.name;
      const [child, call] = id.split(':') as [string, string?];
      if (!call) return;
      if (!children.has(child)) claim();
      if (!children.has(child)) claimBelow();
      const agent = children.get(child);
      owners.set(id, agent);
      if (agent?.agentId === child && begins && since !== undefined) {
        join(agent);
        look();
        show(agent, { status: 'running', toolCount: agent.toolCount + 1 }, agent.status !== 'running');
      }
      return agent?.name;
    },
    settle(status) {
      clearInterval(watch);
      watch = undefined;
      if (live.size) look();
      for (const agent of live.keys()) {
        owners.set(agent.toolCallId, agent);
        if (agent.status === 'running') show(agent, { status });
      }
      live.clear();
      since = undefined;
    },
  };
}
