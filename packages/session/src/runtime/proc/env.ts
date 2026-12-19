// env.ts — the step environment's allow-list.
// It filters the station's own environment at the one place a step or task process's environment is built
// (stepenv.ts stepEnv).
//
// Adding a variable is one line in daemonEnvNames (or daemonEnvPrefixes for a family). Never add
// a credential: step harnesses take theirs from their own files (claude: the operator's ~/.claude;
// pi: the step agent dir's auth.json), aihub's key stays inside the station. This list is the station's own
// environment only: the owner's Pi variables (设置 › Harness › 环境变量) are additions a pi step or task
// carries by the operator's explicit choice, a secret included (stepenv.ts ownerEnv), as a claude step carries its
// settings.json env block.

/**
 * The variables a step process may inherit from the station's environment (supervisor/env.go:28-80,
 * verbatim). POLYFORGE_DATA_DIR and POLYFORGE_SUPERVISOR stay listed as in Go; stepEnv strips every
 * POLYFORGE_* name after this filter anyway.
 */
export const daemonEnvNames: readonly string[] = Object.freeze([
  // process basics
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TZ', 'TMPDIR', 'LANG',
  // the cwd, exported by the loop's /bin/sh itself
  'PWD',
  // network: proxies (both spellings) and the CA bundle overrides
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // the npm registry a machine behind a mirror sets (a URL; npm's credentials live in .npmrc)
  'npm_config_registry',
  // XDG base dirs
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  // polyforge: the data and config dir defaults and the supervision marker (supervisor.go:42 MarkerEnv)
  'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR', 'POLYFORGE_SUPERVISOR',
  // Go toolchain
  'GOPATH', 'GOROOT', 'GOPROXY', 'GOPRIVATE', 'GONOSUMDB', 'GONOPROXY',
  'GOFLAGS', 'GOTOOLCHAIN', 'GO111MODULE', 'GOCACHE', 'GOMODCACHE',
  // Go coverage output dir of an instrumented test build
  'GOCOVERDIR',
  // task-repo git low-speed thresholds (non-credential; an operator's override must survive)
  'GIT_HTTP_LOW_SPEED_LIMIT', 'GIT_HTTP_LOW_SPEED_TIME',
  // the docker client's engine selection (locations and a switch, never a credential)
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
  // the workstation's build isolation (84-image): only this one name crosses
  'BUILDAH_ISOLATION',
]);

/** The variable families a step process may inherit (supervisor/env.go:83). */
export const daemonEnvPrefixes: readonly string[] = Object.freeze(['LC_']);

/** A portable shell variable name (supervisor/env.go:88 envNameRe); anything else is never carried. */
export const envNameRe = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether the station may hand the variable name to a step process: an allow-listed, shell-safe name. */
export function daemonEnvAllowed(name: string): boolean {
  if (!envNameRe.test(name)) return false;
  return allowedNames.has(name) || daemonEnvPrefixes.some((p) => name.startsWith(p));
}

const allowedNames: ReadonlySet<string> = new Set(daemonEnvNames);

// Antigravity's managed command environment. The daemon allow-list above is deliberately unchanged: these two
// switches are explicit additions on every managed agy launch (interactive sessions and the butler, steps, tasks,
// login/status/logout, version probes and the model catalog), never inherited merely because the daemon has them.
// Antigravity keeps its login in files under the shared HOME, so interactive sessions, the butler, steps and tasks
// all see the same login and no token is copied; the same HOME also means its global instructions, plugins, hooks
// and skills are visible to runs, including steps, unless a future release provides a narrower isolation.
export const agyManagedEnv: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  AGY_CLI_DISABLE_AUTO_UPDATE: '1',
});

/** Appends the managed agy switches last so an inherited or caller value cannot turn them off. */
export function withAgyEnv<T extends Record<string, string | undefined>>(env: T): T & Readonly<Record<string, string>> {
  return { ...env, ...agyManagedEnv };
}

/**
 * The environment of a directly started managed agy command (login/status/logout, version probe, model catalog):
 * inherits the station's shared HOME and removes the station passwords, then appends agyManagedEnv last.
 */
export function agyCommandEnv(base: NodeJS.ProcessEnv = process.env,
  additions: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE']) delete env[name];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...env, ...additions })) {
    if (value !== undefined) out[name] = value;
  }
  return Object.assign(out, agyManagedEnv);
}

/** The sorted, deduplicated variable names of environ (KEY=VALUE entries) — names only, never a value. */
export function envNames(environ: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const kv of environ) {
    const name = cutName(kv);
    if (name !== '') seen.add(name);
  }
  return [...seen].sort(byteOrder);
}

/** The name of one KEY=VALUE entry (Go's strings.Cut: the whole entry when it has no "="). */
function cutName(kv: string): string {
  const i = kv.indexOf('=');
  return i < 0 ? kv : kv.slice(0, i);
}

/** Go's sort.Strings order: byte-wise (UTF-16 code units equal it for the ASCII names a shell allows). */
function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
