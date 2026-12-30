import { agyFileNames, agyFiles, agyLetters } from '../agy-background.ts';
import type { AcpAgents } from './acp.ts';

type Status = 'running' | 'completed' | 'failed' | 'stopped';
type Agent = { toolCallId: string; name: string; status: Status; toolCount: number; startedAt?: number; agentId?: string; result?: string };

const lookMs = 1_000;

export function agyAgents(sessionId: string, emit: (event: Record<string, unknown>) => void): AcpAgents {
  const cards = new Map<string, Agent>(), children = new Map<string, Agent>(), below = new Map<string, Agent>();
  const counted = new Set<string>(), read = new Set<string>(), taken = new Set<string>();
  let since: number | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;

  function named(role: string): string {
    let name = role;
    for (let at = 2; taken.has(name); at++) name = `${role} ${at}`;
    taken.add(name);
    return name;
  }

  function show(agent: Agent, change: Partial<Agent> = {}): void {
    const { toolCallId, name, ...run } = Object.assign(agent, change);
    emit({ type: 'subagent_update', toolCallId, toolName: 'Agent', agent: { ...run, tools: [], background: true } });
    if (run.agentId) emit({ type: 'background_task', taskId: run.agentId, kind: 'agent', label: name, status: run.status, startedAt: run.startedAt, toolCallId, detail: 'transcript' });
  }

  function end(agent: Agent, status: Status, result = agent.result): void {
    if (agent.status !== 'running') show(agent, { status: 'running' });
    show(agent, { status, result });
  }

  function claim(): void {
    const found = agyFileNames(agyFiles(sessionId, 'subagents')).map(name => name.slice(0, -5)).filter(id => !children.has(id)).flatMap(id => {
      const letter = agyLetters(id).find(({ sourceMetadata }) => sourceMetadata?.tool?.toolCall.name === 'invoke_subagent');
      return letter ? [{ id, at: letter.timestamp, call: letter.sourceMetadata!.tool!.toolCall }] : [];
    });
    for (const { id, call } of found.sort((a, b) => a.at.localeCompare(b.at))) {
      const card = cards.get(call.id);
      children.set(id, card ?? { toolCallId: call.id, name: named(JSON.parse(call.argumentsJson).Role), status: 'stopped', toolCount: 0, agentId: id });
      if (card) show(card, { agentId: id });
    }
    for (const [parent, agent] of [...children, ...below]) for (const name of agyFileNames(agyFiles(parent, 'subagents'))) below.set(name.slice(0, -5), agent);
  }

  function look(): void {
    claim();
    for (const { sender, timestamp, content } of agyLetters(sessionId, read)) {
      if (since === undefined || Date.parse(timestamp) < since) continue;
      const refused = sender === 'system' ? /^Subagent "([^"]+)" has been explicitly canceled/.exec(content)?.[1] : undefined;
      const agent = children.get(refused ?? sender);
      if (agent) refused ? end(agent, 'stopped') : end(agent, 'completed', content);
    }
  }

  claim();
  return {
    begin() { since = Date.now(); },
    called({ name, toolCallId, rawInput }) {
      if (name !== 'invoke_subagent' && name !== 'send_message') return;
      watch ??= setInterval(look, lookMs).unref();
      if (name === 'send_message') return;
      const { Role, Prompt, TypeName } = rawInput as Record<string, string>;
      const agent: Agent = { toolCallId: toolCallId as string, name: named(Role!), status: 'running', toolCount: 0, startedAt: Date.now() };
      cards.set(agent.toolCallId, agent);
      return { args: { description: agent.name, prompt: Prompt, subagent_type: TypeName }, show: () => show(agent) };
    },
    failed(id) {
      const agent = cards.get(id);
      if (agent) end(agent, 'failed');
    },
    takeCall(id) {
      const [child, call] = id.split(':') as [string, string?];
      if (!call) return;
      const fresh = !counted.has(id);
      if (fresh) look();
      const agent = children.get(child);
      if (agent && fresh) {
        counted.add(id);
        if (since !== undefined) show(agent, { status: 'running', toolCount: agent.toolCount + 1 });
      }
      return (agent ?? below.get(child))?.name;
    },
    settle(status) {
      clearInterval(watch);
      watch = undefined;
      if (since === undefined) return;
      look();
      since = undefined;
      for (const agent of new Set([...cards.values(), ...children.values()])) if (agent.status === 'running') end(agent, status);
    },
  };
}
