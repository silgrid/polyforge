import type { EngineTransport, WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';

export type RawJSON = Buffer;

export interface OpIdentity {
  user: string;
  step: string;
  task: string;
}

export interface OpContext extends WorkContext<AihubClient> {
  hub: AihubClient;
  engine: EngineTransport;
  profile: string;
  identity: OpIdentity;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now: () => Date;
  signal?: AbortSignal;
}

export type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

declare module '@polyforge/contract/host' {
  interface CallContexts {
    hub: OpContext;
    local: import('./call-context.ts').CallContext;
  }
}
