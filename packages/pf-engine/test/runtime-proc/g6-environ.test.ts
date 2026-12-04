// Gate G6 (polyforge#286 dev.29 D1b, A1 H3): a REAL process started with stepEnv's answer, read back through
// /proc/<pid>/environ. The station's environment is faked: its password, provider keys, aihub keys and a renamed
// copy of a configured secret must not reach the step; the step token and the contract's names must.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { procEnviron } from '../../src/runtime/proc/procinfo_linux.ts';
import { daemonEnvAllowed } from '../../src/runtime/proc/env.ts';
import { isStepEnvPfName, stepEnv } from '../../src/runtime/proc/stepenv.ts';
import { owning, runMarker, until } from './helpers.ts';

test('G6: the step process environ carries no station password and no key', { timeout: 30_000 }, () => owning(async (o) => {
  const fake = (name: string) => `fake-${name.toLowerCase()}-${runMarker('v')}`;
  const aihubKey = fake('aihub'), pushCred = fake('push');
  const station: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/home/station', LANG: 'C.UTF-8',
    PF_STATION_PASSWORD: fake('password'), PF_STATION_WORKSPACE: '/workspace', PF_API_KEY: aihubKey,
    POLYFORGE_API_KEY: aihubKey, AIHUB_API_KEY: aihubKey, ANTHROPIC_API_KEY: fake('anthropic'),
    ANTHROPIC_AUTH_TOKEN: fake('anthropic-token'), OPENAI_API_KEY: fake('openai'), GITHUB_TOKEN: pushCred,
    NPM_TOKEN: fake('npm'), CLAUDE_CODE_OAUTH_TOKEN: fake('claude'), MISE_DATA_DIR: '/home/station/.local/share/mise',
    // allow-listed names carrying a configured secret's value: dropped by value, whatever the name
    LC_SMUGGLE: aihubKey, http_proxy: pushCred,
  };
  const wi = runMarker('wi_g6');
  o.marker(wi, 'm-g6');
  const token = `pfst_${runMarker('fake')}`;
  const env = stepEnv({
    base: station,
    additions: {
      PF_WI_ID: wi, PF_DAEMON_ID: 'm-g6', PF_DAEMON_SOCKET: '/data/daemon.sock', PF_ROUND: '1', PF_STEP: 'build',
      PF_SPAWN: '1', PF_TOOL_WINDOW_MS: '1800000', PF_CAPSULE: '/c', PF_PARAM_IMAGE: 'golang:1.24',
      PF_STEP_TOKEN: token, TMPDIR: '/c/artifacts/downloads/tmp',
    },
    secrets: [aihubKey, pushCred],
  });
  const pid = o.start('sleep', ['300'], { env }).pid!;
  // uv_spawn returns after the exec; wait on the marker anyway so a fork-time copy of this process is never read
  assert.ok(await until(async () => (await procEnviron(pid).catch((): string[] => [])).includes(`PF_WI_ID=${wi}`)));
  const environ = (await procEnviron(pid)).filter((kv) => kv !== '');
  const names = environ.map((kv) => kv.slice(0, kv.indexOf('=')));

  assert.equal(names.includes('PF_STATION_PASSWORD'), false, 'the station password reached the step');
  const secretValues = Object.entries(station).filter(([k]) => !['PATH', 'HOME', 'LANG', 'PF_STATION_WORKSPACE', 'MISE_DATA_DIR'].includes(k))
    .map(([, v]) => v);
  for (const kv of environ) {
    const value = kv.slice(kv.indexOf('=') + 1);
    assert.equal(secretValues.includes(value), false, `a key's value reached the step under ${kv.slice(0, kv.indexOf('='))}`);
  }
  for (const n of names) {
    // every name is allow-listed, the contract's, a param or the token — nothing else
    const ok = n.startsWith('PF_') || n.startsWith('POLYFORGE_') ? isStepEnvPfName(n) : daemonEnvAllowed(n);
    assert.ok(ok, `${n} reached the step`);
    assert.equal(/^(ANTHROPIC_|AIHUB_|CLAUDE_CODE_|OPENAI_)/.test(n), false, n);
  }
  assert.ok(environ.includes(`PF_STEP_TOKEN=${token}`));
  assert.ok(environ.includes(`PF_WI_ID=${wi}`) && environ.includes('PF_DAEMON_ID=m-g6'));
  assert.ok(environ.includes(`PATH=${station.PATH}`), 'the station PATH (mise shims first) reaches the step unchanged');
  assert.equal(names.includes('PF_STATION_WORKSPACE'), false);
}));
