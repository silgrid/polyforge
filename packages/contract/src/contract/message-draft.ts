/**
 * How a chat reply a session was asked to draft stands: `working`, the session was asked; `written`, its text waits to be
 * sent; `unwritten`, its reply ended without one; `sent`; `done`, its owner stopped it, put it away or asked anew.
 */
export type DraftState = 'working' | 'written' | 'unwritten' | 'sent' | 'done';

/** One row of the page's GET /api/message-drafts. `profile` and `conversation` name the chat; at most one draft of a chat is neither sent nor done. */
export type MessageDraft = {
  id: string; state: DraftState;
  /** Of an unwritten draft whose question never reached the session: why, in a sentence for the page. */
  reason?: string;
  profile: string; conversation: string; group: boolean;
  /** What the page calls the chat: the other person, or the group. */
  name: string;
  /** The head of the first message handed over, on one line, and how many went with it, itself included. */
  first: string; count: number;
  session: string; sessionName: string;
  text?: string;
  at: string; changedAt: string;
};
