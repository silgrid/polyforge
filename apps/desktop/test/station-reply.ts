import { AnswerLost, CommandOutcomeUnknown, errorText, HostRefused, HostUnavailable, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { Action, Input, Output } from '@polyforge/contract';
import type { Workstation } from '@polyforge/ui/session/connection';

export type StationReply<T> = { ok: true; value: T } | { ok: false; error: string; outcome?: 'unknown' | 'refused'; answerLost?: true;
  afterTurn?: true; waitAvailability?: true; unavailable?: true; denied?: true };

export function replying(workstation: Workstation) {
  return {
    async call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal): Promise<StationReply<Output<A>>> {
      try {
        return { ok: true, value: await workstation.call(action, input, signal) };
      } catch (error) {
        return { ok: false, error: errorText(error), ...(error instanceof CommandOutcomeUnknown && { outcome: 'unknown' }),
          ...(error instanceof AnswerLost && { answerLost: true }),
          ...(error instanceof WriteRefused && { outcome: 'refused' }),
          ...(error instanceof TurnRefused && { afterTurn: true, ...(error.waitAvailability && { waitAvailability: true }) }),
          ...(error instanceof HostUnavailable && { unavailable: true }),
          ...(error instanceof HostRefused && { denied: true }) };
      }
    },
    close: () => workstation.close(),
    subscribeTopic: workstation.subscribeTopic,
  };
}
