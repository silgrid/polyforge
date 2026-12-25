/**
 * How a chat reply a session was asked to draft stands: `working`, the session was asked; `written`, its text waits to be
 * sent; `unwritten`, its reply ended without one; `sent`; `done`, nobody waits for it any more.
 */
export type DraftState = 'working' | 'written' | 'unwritten' | 'sent' | 'done';

/** One row of the page's GET /api/message-drafts. `profile` and `conversation` name the chat; at most one draft of a chat is neither sent nor done. */
export type MessageDraft = {
  id: string; state: DraftState; profile: string; conversation: string;
  group: boolean;
  /** What the page calls the chat: the other person, or the group. */
  name: string;
  /** The messages handed over, each under the name its writer goes by; the owner's own are 我. */
  messages: { id: string; from: string; text: string }[];
  session: string; sessionName: string;
  /** What the owner asked for beside the messages. */
  note?: string;
  text?: string;
  at: string; changedAt: string;
};
