import type { Action, Input, Output, Transport } from '@polyforge/contract';

/** `signal` stops a read. */
export const call = <A extends Action>(transport: Transport, action: A, input: Input<A>, signal?: AbortSignal): Promise<Output<A>> =>
  transport.call(action, input, signal);
