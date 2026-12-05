// env.ts — the environment the config paths derive from (polyforge#286
// dev.29 CDEDUP item 7). Go reads os.Getenv: one process, one invocation.
// A TS pf invocation runs inside a process that may host others (the
// station, an in-process test), so the invocation's environment is scoped:
// the CLI kernel runs each invocation under withEnv(its env), and every
// derived path — the home ($HOME, os.UserHomeDir: "" when unset, no passwd
// fallback), $XDG_CONFIG_HOME → cli.toml, $POLYFORGE_DATA_DIR → the data dir
// and default daemon socket, the PF_DAEMON_SOCKET / PF_USER_ID overlays, the
// `~` of a workspace key — reads configEnv(). Outside any scope (the station,
// the engine) it is the process environment, as before.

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
