// env.ts — the step environment's allow-list (polyforge#286 dev.29 D1b, TS-SPLIT F8).
// Go: internal/polyforge/supervisor/env.go:26-172 (daemonEnvNames, daemonEnvPrefixes, envNameRe,
// DaemonEnvAllowed, EnvNames, SuspectDaemonEnv). The supervisor package itself is not ported
// (`pf daemon ensure` and `pf supervise` are gone); only this list moves, and it now filters the
// station's own environment at the one place a step or task process's environment is built
// (stepenv.ts stepEnv). DaemonEnv and DaemonLaunchEnv built the ensure/supervise launch
// environment and have no TS caller.
//
// Adding a variable is one line in daemonEnvNames (or daemonEnvPrefixes for a family). Never add
// a credential: step harnesses take theirs from their own files (claude: the operator's ~/.claude;
// pi: the step agent dir's auth.json), aihub's key stays inside the station. This list is the station's own
// environment only: the owner's Pi variables (设置 › Harness › 环境变量, polyforge#326) are additions a pi step or task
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
  // polyforge: the data dir default and the supervision marker (supervisor.go:42 MarkerEnv)
  'POLYFORGE_DATA_DIR', 'POLYFORGE_SUPERVISOR',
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
  // mise's directories and trusted config root (directories and a path, never a credential): a shim on the step
  // PATH is mise itself and finds the owner's tool versions through them (apps/workstation/service/mise-shims.ts)
  'MISE_DATA_DIR', 'MISE_CONFIG_DIR', 'MISE_CACHE_DIR', 'MISE_STATE_DIR', 'MISE_TRUSTED_CONFIG_PATHS',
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
