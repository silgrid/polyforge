export type DraftState = 'working' | 'written' | 'unwritten' | 'sent' | 'done';

export type MessageDraft = {
  id: string; state: DraftState;
  reason?: string;
  profile: string; conversation: string; group: boolean;
  name: string;
  first: string; count: number;
  session: string; sessionName: string;
  text?: string;
  at: string; changedAt: string;
};
