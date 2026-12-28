/** How a round stands for the owner of this host; the last three are a draft's alone, `drafted` one whose text waits to be sent. */
export type AgentRoundState = 'pending' | 'waiting' | 'working' | 'answered' | 'undelivered' | 'done' | 'drafted' | 'unwritten' | 'sent';

/**
 * Who stands on one side of a round, or wrote one of its letters: `mine` is this host's owner, else `person`. `agent`
 * acts for them, absent while nobody does.
 */
export type AgentParty = {
  mine: boolean; person?: string;
  /** Of a draft: the chat its messages came from, the other person or the group. */
  chat?: string;
  agent?: 'session' | 'butler';
  /** A session's name, absent when it has none its reader may see. */
  name?: string;
  /** A butler's ticket: its id, and `<project>#<seq>` where it is known. */
  wi?: string; workItem?: string;
  /** The owner's own session on another host: that host. */
  host?: string;
  /** The session's id on this host, while its history is here. */
  session?: string;
};

/**
 * One matter agents wrote each other about. `id` is its AIHub conversation, or with no `profile` the first letter of one
 * this host keeps. A `pending` one goes from who wrote last to its owner: `gone` is the session it was for, '' unnamed.
 * `draft`: the reply a session was asked to write for a chat, which its owner sends (message-draft.ts).
 */
export type AgentRound = {
  id: string; profile?: string; draft?: true; title: string; from: AgentParty; to: AgentParty; state: AgentRoundState;
  gone?: string; lastId: string; lastAt: string;
};
/** `at`: when it was written; a draft's messages do not say. */
export type AgentRoundLetter = { id: string; at?: string; text: string; from: AgentParty; undelivered?: true };

export const agentRoundGroups = ['pending', 'away', 'local', 'done'] as const;
export type AgentRoundGroup = typeof agentRoundGroups[number];

/** A system reminder in the owner's box. `reason`: why a ticket did not start; `session`: who a letter did not reach. */
export type AgentNotice = { id: string; at: string; text: string; read: boolean; wi?: string; slug?: string; reason?: string; session?: string };

/**
 * The page's GET /api/agent-rounds: of each group its latest rounds, as many as asked for, and how many there are.
 * A paired device gets no `local` group and no reminders; `?profile=`, one AIHub's rounds alone, has neither too.
 * `missing`: the AIHubs whose rounds are left out, and why; `hubs`: those that answered, each with its part of the counts.
 */
export type AgentIndex = {
  groups: Partial<Record<AgentRoundGroup, { total: number; rows: AgentRound[] }>>;
  notices: AgentNotice[]; missing: { profile: string; reason: string }[];
  hubs: { profile: string; total: Partial<Record<AgentRoundGroup, number>> }[];
};
