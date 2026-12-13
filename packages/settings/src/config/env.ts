// In-process invocations may overlap; their home and data paths must stay separate.

import { AsyncLocalStorage } from 'node:async_hooks';

/** An environment: name → value (undefined = unset). */
export type Env = Readonly<Record<string, string | undefined>>;

const scope = new AsyncLocalStorage<Env>();

/** The environment of the running invocation (withEnv), else the process's. */
export function configEnv(): Env {
  return scope.getStore() ?? process.env;
}

/** Runs fn with env as configEnv() for everything it calls, awaited work included. */
export function withEnv<T>(env: Env, fn: () => T): T {
  return scope.run(env, fn);
}
