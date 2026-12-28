// Never add a credential here: a step's harness takes its own from its own files, and AIHub's key stays inside the station.

export const daemonEnvNames: readonly string[] = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TZ', 'TMPDIR', 'LANG',
  'PWD',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'npm_config_registry',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR', 'POLYFORGE_SUPERVISOR',
  'GOPATH', 'GOROOT', 'GOPROXY', 'GOPRIVATE', 'GONOSUMDB', 'GONOPROXY',
  'GOFLAGS', 'GOTOOLCHAIN', 'GO111MODULE', 'GOCACHE', 'GOMODCACHE',
  'GOCOVERDIR',
  'GIT_HTTP_LOW_SPEED_LIMIT', 'GIT_HTTP_LOW_SPEED_TIME',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
  'BUILDAH_ISOLATION',
]);

export const daemonEnvPrefixes: readonly string[] = Object.freeze(['LC_']);

export const envNameRe = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function daemonEnvAllowed(name: string): boolean {
  if (!envNameRe.test(name)) return false;
  return allowedNames.has(name) || daemonEnvPrefixes.some((p) => name.startsWith(p));
}

const allowedNames: ReadonlySet<string> = new Set(daemonEnvNames);
