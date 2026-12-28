import { agyCommandEnv as agyCommandEnvFrom, agyManagedEnv, withAgyEnv } from '@polyforge/contract';

// What a step or task process inherits from the station's own environment (stepenv.ts stepEnv). Never add a credential:
// step harnesses take theirs from their own files (claude: the operator's ~/.claude; pi: the step agent dir's auth.json),
// and aihub's key stays inside the station. The owner's Pi variables (设置 › Harness › 环境变量) are not inherited but
// additions, a secret included, by the operator's explicit choice (stepenv.ts ownerEnv).

/** stepEnv strips every POLYFORGE_* name after this filter, the ones listed here too. */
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
  // polyforge: the data and config dir defaults and the supervision marker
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
  // the workstation's build isolation
  'BUILDAH_ISOLATION',
]);

export const daemonEnvPrefixes: readonly string[] = Object.freeze(['LC_']);

/** Any other name is never carried. */
export const envNameRe = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function daemonEnvAllowed(name: string): boolean {
  if (!envNameRe.test(name)) return false;
  return allowedNames.has(name) || daemonEnvPrefixes.some((p) => name.startsWith(p));
}

const allowedNames: ReadonlySet<string> = new Set(daemonEnvNames);

export { agyManagedEnv, withAgyEnv };

/**
 * For an agy command the station starts itself (login, status, logout, version probe, model catalog): the station's shared
 * HOME, without its passwords.
 */
export function agyCommandEnv(base: NodeJS.ProcessEnv = process.env,
  additions: Readonly<Record<string, string>> = {}): Record<string, string> {
  return agyCommandEnvFrom(base, additions);
}
