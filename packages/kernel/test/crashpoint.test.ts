// crashpoint (polyforge#286 dev.29 K0 F2; Go: internal/common/crashpoint): PF_CRASH_AT is read once at start;
// at(point) SIGKILLs the process when it names that point and does nothing otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CRASH_ENV } from '../../pf-core/src/contract/index.ts';
import { EnvVar } from '../src/crashpoint/index.ts';

const mod = new URL('../src/crashpoint/index.ts', import.meta.url).href;

function run(env: string | undefined, body: string) {
  const childEnv = { ...process.env };
  delete childEnv.PF_CRASH_AT;
  if (env !== undefined) childEnv.PF_CRASH_AT = env;
  const script = `import { at } from ${JSON.stringify(mod)};\n${body}\nprocess.stdout.write('survived');`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: childEnv, encoding: 'utf8', timeout: 20_000 });
}

test('EnvVar is the contract switch', { timeout: 5_000 }, () => {
  assert.equal(EnvVar, CRASH_ENV);
});

test('PF_CRASH_AT=x: at("x") is a SIGKILL, nothing after it runs', { timeout: 30_000 }, () => {
  const r = run('x', `process.stdout.write('before;'); at('x');`);
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(r.status, null);
  assert.equal(r.stdout, 'before;');
});

test('another point, an unset switch, or a switch set after start: at() returns', { timeout: 30_000 }, () => {
  for (const [env, body] of [
    ['y', `at('x');`],
    ['', `at('');`],
    [undefined, `at('x');`],
    [undefined, `process.env.PF_CRASH_AT = 'x'; at('x');`],
  ] as const) {
    const r = run(env, body);
    assert.equal(r.signal, null, `${env} ${body}`);
    assert.equal(r.status, 0, `${env} ${body}: ${r.stderr}`);
    assert.equal(r.stdout, 'survived');
  }
});
