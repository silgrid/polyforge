import type { Agent } from '@polyforge/contract';
import type { AgentsIcon } from './agents.ts';

export function AgentMenu(_props: {
  anchor: HTMLElement; icon: AgentsIcon; agents: Agent[]; onPick: (agent?: string) => void; onManage: () => void; onClose: () => void;
}) {
  return null;
}
