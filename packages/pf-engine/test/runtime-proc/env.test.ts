// The step environment's allow-list (polyforge#286 dev.29 D1b). Go: internal/polyforge/supervisor/env_test.go
// and git_lowspeed_allowlist_repro_test.go. Go's DaemonEnv built the ensure/supervise launch environment;
// its TS successor is stage 1 of stepEnv, so the DaemonEnv cases run through `filtered` below — stepEnv
// with no additions and no secrets, which also strips POLYFORGE_* (stage 2): the one difference from
// DaemonEnv's answer, asserted where a case carries such a name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daemonEnvAllowed, envNames } from '../../src/runtime/proc/env.ts';
import { stepEnv } from '../../src/runtime/proc/stepenv.ts';

/** KEY=VALUE entries as an environment record (the first of a repeated name wins, as in DaemonEnv). */
function record(environ: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of environ) {
    const i = kv.indexOf('=');
    if (i < 0) continue;
    const name = kv.slice(0, i);
    if (!(name in out)) out[name] = kv.slice(i + 1);
  }
  return out;
}

/** The base filter alone, as sorted KEY=VALUE entries (DaemonEnv's shape). */
function filtered(environ: string[]): string[] {
  return Object.entries(stepEnv({ base: record(environ), additions: {}, secrets: [] }))
    .map(([k, v]) => `${k}=${v}`).sort();
}

const names = (entries: string[]) => entries.map((kv) => kv.slice(0, kv.indexOf('=')));

test('TestDaemonEnvAllowList', { timeout: 10_000 }, () => {
  const input = ['PATH=/bin', 'HOME=/h', 'LC_ALL=C', 'https_proxy=x', 'NO_PROXY=y', 'POLYFORGE_DATA_DIR=/d',
    'ANTHROPIC_AUTH_TOKEN=junk', 'FOO_TOKEN=junk', 'POLYFORGE_V1_API_KEY=junk', 'TMUX=/t', 'CLAUDECODE=1',
    'PF_CHAT_ID=c', 'POLYFORGE_SUPERVISOR=caller', 'PATH=/dup', 'malformed', '=x',
    'LC_$(touch X)=x', 'LC_A B=x', 'LC_X-Y=x', 'TZ=', 'GOPATH=/g', 'GOMODCACHE=/m', 'GOFLAGS=-mod=mod'];
  // Go's want minus POLYFORGE_DATA_DIR: allow-listed, then stripped with every POLYFORGE_* name
  const want = ['GOFLAGS', 'GOMODCACHE', 'GOPATH', 'HOME', 'LC_ALL', 'NO_PROXY', 'PATH', 'TZ', 'https_proxy'];
  const got = filtered(input);
  assert.deepEqual(names(got).sort(), [...want].sort());
  assert.ok(daemonEnvAllowed('POLYFORGE_DATA_DIR'), 'the list itself is Go\'s, POLYFORGE_DATA_DIR included');
  assert.ok(got.includes('PATH=/bin') && got.includes('TZ='), 'the first PATH entry must win and an empty value is kept');
  for (const bad of ['LC_$(touch X)', 'LC_A B', 'LC_X-Y', '', '1A']) {
    assert.equal(daemonEnvAllowed(bad), false, `a non-shell name ${JSON.stringify(bad)} is allowed`);
  }
  for (const k of ['GOPATH', 'GOROOT', 'GOPROXY', 'GOPRIVATE', 'GONOSUMDB', 'GONOPROXY', 'GOFLAGS', 'GOTOOLCHAIN',
    'GO111MODULE', 'GOCACHE', 'GOMODCACHE']) {
    assert.ok(daemonEnvAllowed(k), `the Go toolchain variable ${k} is not allowed`);
  }
});

test('TestDaemonEnvCarriesTheDockerEngineSelection', { timeout: 10_000 }, () => {
  const got = filtered(['DOCKER_HOST=tcp://10.0.0.5:2376', 'DOCKER_CONTEXT=remote', 'DOCKER_CONFIG=/h/.docker',
    'DOCKER_CERT_PATH=/h/.docker/tls', 'DOCKER_TLS_VERIFY=1', 'DOCKER_AUTH_TOKEN=junk', 'DOCKER_BUILDKIT=1']);
  assert.deepEqual(got, ['DOCKER_CERT_PATH=/h/.docker/tls', 'DOCKER_CONFIG=/h/.docker', 'DOCKER_CONTEXT=remote',
    'DOCKER_HOST=tcp://10.0.0.5:2376', 'DOCKER_TLS_VERIFY=1']);
});

test('the station\'s mise directories reach a step: a shim reads its version from them (no credential)', { timeout: 10_000 }, () => {
  const mise = ['MISE_DATA_DIR=/h/.local/share/mise', 'MISE_CONFIG_DIR=/h/.config/mise', 'MISE_CACHE_DIR=/h/.cache/mise',
    'MISE_STATE_DIR=/h/.local/state/mise', 'MISE_TRUSTED_CONFIG_PATHS=/workspace'];
  assert.deepEqual(filtered([...mise, 'MISE_GITHUB_TOKEN=junk', 'MISE_ENV=prod']), [...mise].sort());
});

test('envNames: sorted, deduplicated names', { timeout: 10_000 }, () => {
  assert.deepEqual(envNames(['B=1', 'A=2', 'B=3']), ['A', 'B']);
});

test('TestDaemonEnvCarriesTheNpmRegistryOnly', { timeout: 10_000 }, () => {
  const got = filtered(['npm_config_registry=https://npm.corp/', 'npm_config__authToken=junk', 'NPM_TOKEN=junk',
    'npm_config_cache=/h/.npm']);
  assert.deepEqual(got, ['npm_config_registry=https://npm.corp/']);
});

// nvm refuses to work under an npm prefix setting: a step's environment never carries one, so an owner's nvm in a step works.
test('npm prefix settings never reach a step: NPM_CONFIG_PREFIX, npm_config_prefix, PREFIX', { timeout: 10_000 }, () => {
  assert.deepEqual(filtered(['NPM_CONFIG_PREFIX=/h/.local', 'npm_config_prefix=/h/.local', 'PREFIX=/opt/x', 'PATH=/usr/bin']), ['PATH=/usr/bin']);
});

test('TestDaemonEnvCarriesTheBuildahIsolation', { timeout: 10_000 }, () => {
  const got = filtered(['BUILDAH_ISOLATION=chroot', 'BUILDAH_FAKE=junk', 'BUILDAH_ISOLATION_LATER=junk']);
  assert.deepEqual(got, ['BUILDAH_ISOLATION=chroot']);
  assert.ok(daemonEnvAllowed('BUILDAH_ISOLATION'));
  assert.equal(daemonEnvAllowed('BUILDAH_ISOLATION_LATER'), false);
});

test('TestDaemonEnvKeepsGitLowSpeedOverrides', { timeout: 10_000 }, () => {
  const got = filtered(['PATH=/bin', 'GIT_HTTP_LOW_SPEED_LIMIT=204800', 'GIT_HTTP_LOW_SPEED_TIME=900']);
  assert.ok(got.includes('GIT_HTTP_LOW_SPEED_LIMIT=204800'), String(got));
  assert.ok(got.includes('GIT_HTTP_LOW_SPEED_TIME=900'), String(got));
  for (const name of ['GIT_HTTP_LOW_SPEED_LIMIT', 'GIT_HTTP_LOW_SPEED_TIME']) assert.ok(daemonEnvAllowed(name), name);
});

test('TestDaemonEnvOpensOnlyTheTwoGitLowSpeedNames', { timeout: 10_000 }, () => {
  for (const name of ['GIT_HTTP_LOW_SPEED_BYTES', 'GIT_HTTP_LOW_SPEED', 'GIT_ASKPASS', 'GIT_SSH_COMMAND',
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_TRACE', 'GIT_TERMINAL_PROMPT']) {
    assert.equal(daemonEnvAllowed(name), false, `the filter opened ${name}`);
  }
  assert.deepEqual(filtered(['GIT_ASKPASS=/tmp/ask', 'GIT_TRACE=1', 'GIT_CONFIG_GLOBAL=/tmp/cfg']), []);
});
