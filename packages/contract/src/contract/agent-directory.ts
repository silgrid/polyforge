import type { AgentEntry } from './gen/api.ts';

/**
 * One row of the page's GET /api/local-agents, beside the directory's own fields: a session, a ticket's step or its
 * butler. `session` is the session behind a session's or a butler's address; `title` is there once a person named it.
 */
export type LocalAgent = {
  address: string; role: 'session' | 'step' | 'butler'; session?: string; name: string; title?: string; mailed: boolean;
  /** The ticket of a step or a butler, as `<project>#<seq>`. */
  workItem?: string;
  projects: string[];
  /** Epoch ms of its latest message. */
  lastMessageAt?: number;
};

/**
 * The page's GET /api/aihub-agents: a page of the AIHub directory without this host's own agents. `me` is the AIHub user
 * this host acts for; `profile` is set while the host is connected to more than one AIHub.
 */
export type AihubAgents = { agents: AgentEntry[]; next_cursor?: string; me?: string; profile?: string };
