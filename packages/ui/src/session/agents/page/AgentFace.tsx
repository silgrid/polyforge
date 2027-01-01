import type { Agent } from '@polyforge/contract';
import { isCustom } from '@polyforge/ui/kit/browser';

export const AgentFace = ({ agent }: { agent: Agent }) =>
  <span className="agents-face" data-face={[...agent.name][0]} data-own={isCustom(agent) || undefined} aria-hidden="true" />;
