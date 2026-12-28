// In-process invocations may overlap; their home and data paths must stay separate.

import { AsyncLocalStorage } from 'node:async_hooks';

/** undefined = unset */
export type Env = Readonly<Record<string, string | undefined>>;

const scope = new AsyncLocalStorage<Env>();

export function configEnv(): Env {
  return scope.getStore() ?? process.env;
}

/** configEnv() answers env for everything fn calls, awaited work included. */
export function withEnv<T>(env: Env, fn: () => T): T {
  return scope.run(env, fn);
}
