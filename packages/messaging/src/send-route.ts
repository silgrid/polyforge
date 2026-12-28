import { parseAddress } from '@polyforge/contract';

/** A person's AIHub user id, alone or in an address. */
export function hubUserId(value: string): string | undefined {
  const parsed = parseAddress(value);
  if (parsed?.kind === 'user') return parsed.domain === 'aihub' ? parsed.id : undefined;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ? value : undefined;
}

export type SendRoute =
  | { via: 'refused'; why: 'step' | 'conversation' | 'no-session' }
  | { via: 'person'; user: string }
  | { via: 'local' | 'mailbox' | 'chat' };

export function sendRoute({ to, member, conversation, inStep, inSession }: {
  to: string; member: string; conversation: string; inStep: boolean; inSession: boolean;
}): SendRoute {
  const local = member.trim() !== '' || to.startsWith('agent:') || to === 'user:owner@localhost';
  if (inStep && (conversation !== '' || to === 'user:owner@localhost' || (!local && to !== 'butler'))) return { via: 'refused', why: 'step' };
  if (conversation !== '') return inSession ? { via: 'refused', why: 'conversation' } : { via: 'chat' };
  if (local) return { via: 'local' };
  const user = to === 'owner' || to === 'butler' ? undefined : hubUserId(to);
  if (user !== undefined && inSession) return { via: 'person', user };
  if (user !== undefined && to.startsWith('user:')) return { via: 'refused', why: 'no-session' };
  return { via: /^(?:owner(?:@|$)|butler(?:$|:)|session:)/.test(to) ? 'mailbox' : 'chat' };
}
