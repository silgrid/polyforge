import type { CallInput } from '../client.ts';
import type { Operation } from '../op.ts';

export interface WorkContext<Hub> {
  hub: Hub;
  identity: { user: string; task: string };
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
}

export type Op<I, R, Hub> = (ctx: WorkContext<Hub>, input: I) => Promise<R>;
