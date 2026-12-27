import { AnswerLost, CommandOutcomeUnknown, HostRefused, HostUnavailable, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { Action, Input, Transport } from '@polyforge/contract';
/** `signal`: a read that stops when it aborts (Transport.call). */
export async function call<A extends Action>(transport: Transport, action: A, input: Input<A>, signal?: AbortSignal) {
  let result;
  try {
    result = await transport.call(action, input, signal);
  } catch (failure) {
    if (action === 'send' || action === 'answer' || action === 'stop') {
      throw new CommandOutcomeUnknown('命令结果未知，请查看会话状态。', { cause: failure });
    }
    throw failure;
  }
  if (!result.ok) {
    throw result.outcome === 'unknown' ? new (result.answerLost ? AnswerLost : CommandOutcomeUnknown)(result.error)
      : result.outcome === 'refused' ? result.afterTurn ? new TurnRefused(result.error, result.waitAvailability === true) : new WriteRefused(result.error)
      : result.unavailable ? new HostUnavailable(result.error) : result.denied ? new HostRefused(result.error) : new Error(result.error);
  }
  return result.value;
}
