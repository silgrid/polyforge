import type { Agent } from '@polyforge/contract';

export const AgentFace = ({ agent: { name, builtin } }: { agent: Agent }) =>
  <span className="agents-face" data-face={[...name][0]} data-own={!builtin || undefined} aria-hidden="true" />;
