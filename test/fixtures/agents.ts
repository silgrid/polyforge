import type { Agent, AgentChange, AgentsReply } from '@polyforge/contract';

/** An agent the way a user makes or edits one: its draft, then 「保存」. */
export async function saveAgent(change: (input: AgentChange) => Promise<AgentsReply>,
  { name, note = '', prompt, public: shared, callable, ...picks }: Omit<Agent, 'id' | 'builtin' | 'note'> & { note?: string }, id?: string): Promise<string> {
  const { saved } = await change({ action: 'draft', id });
  for (const edit of [{ name }, { note }, { prompt }, { picks }, ...(shared === undefined ? [] : [{ public: shared }]), ...(callable === undefined ? [] : [{ callable }])]) {
    await change({ action: 'draft-change', id: saved!, change: edit });
  }
  await change({ action: 'draft-save', id: saved! });
  return saved!;
}
