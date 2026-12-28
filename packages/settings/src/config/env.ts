import { AsyncLocalStorage } from 'node:async_hooks';

export type Env = Readonly<Record<string, string | undefined>>;

const scope = new AsyncLocalStorage<Env>();

export function configEnv(): Env {
  return scope.getStore() ?? process.env;
}

export function withEnv<T>(env: Env, fn: () => T): T {
  return scope.run(env, fn);
}
