// envs.test.ts — the doctor's "environment declarations" row over mapped workspaces' .repo clones.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { envDeclsRow } from '../../src/verbs/doctor/envs.ts';
import { doctorChecks } from '../../src/verbs/doctor/ladder.ts';
import { Temps } from './helpers.ts';

const t = new Temps();
afterEach(async () => {
  await t.cleanup();
});
const T = { timeout: 60_000 };
const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
// built at run time, so no secret-shaped literal sits in this file
const token = 'ghp_' + 'Zz9'.repeat(12);

function decl(run: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ format: 'pf-env/1', kind: 'personal', deploy: { run, timeout_minutes: 5 }, vars: [], credentials: [], ...extra });
}

/** ws/.repo/<name> with a .git and the given files under .polyforge/envs/. */
function clone(ws: string, name: string, envs: Record<string, string>): void {
  const dir = join(ws, '.repo', name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  if (Object.keys(envs).length === 0) return;
  mkdirSync(join(dir, '.polyforge', 'envs'), { recursive: true });
  for (const [f, body] of Object.entries(envs)) writeFileSync(join(dir, '.polyforge', 'envs', f), body);
}

test('TestDoctorEnvDeclarationsRow', T, async (tt) => {
  await tt.test('none', () => {
    const ws = join(t.dir(), 'ws');
    clone(ws, 'plain', {});
    assert.deepEqual(envDeclsRow([ws]), { name: 'environment declarations', status: 'pass', detail: 'no mapped repo declares an environment (.polyforge/envs/<name>.json)' });
  });
  await tt.test('sound', () => {
    const ws = join(t.dir(), 'ws');
    clone(ws, 'app', { 'staging.json': decl('./deploy.sh'), 'README.md': 'how to deploy\n' });
    assert.deepEqual(envDeclsRow([ws]), {
      name: 'environment declarations', status: 'pass', detail: `every declaration reads as pf-env/1: \`app\` (${ws}): staging`,
      items: [{ subject: `app (${ws})`, name: 'staging', status: 'pass' }],
    });
  });
  await tt.test('refused', () => {
    const ws = join(t.dir(), 'ws');
    clone(ws, 'app', { 'staging.json': decl(`TOKEN=${token} ./deploy.sh`), 'lab.json': decl('./d.sh', { region: 'eu' }), 'ok.json': decl('./d.sh') });
    const c = envDeclsRow([ws]);
    assert.equal(c.status, 'fail');
    assert.ok(!JSON.stringify(c).includes(token), c.detail);
    for (const w of [
      'lab.json: region: unknown key',
      'staging.json: deploy.run: carries a secret-shaped literal (github_token)',
      `sound: \`app\` (${ws}): ok`,
    ]) assert.ok(c.detail.includes(w), c.detail);
    assert.deepEqual(c.items!.map((i) => [i.name, i.status]), [['lab', 'fail'], ['ok', 'pass'], ['staging', 'fail']]);
  });
  await tt.test('warn', () => {
    const ws = join(t.dir(), 'ws');
    clone(ws, 'app', { 'staging.json': decl('scp app 10.20.30.40:/srv') });
    const c = envDeclsRow([ws]);
    assert.equal(c.status, 'warn');
    assert.ok(c.detail.includes('deploy.run: an address-shaped literal (ip address)') && !c.detail.includes('10.20.30.40'), c.detail);
  });
  await tt.test('a bad file name', () => {
    const ws = join(t.dir(), 'ws');
    clone(ws, 'app', { 'Staging.json': decl('./d.sh') });
    const c = envDeclsRow([ws]);
    assert.equal(c.status, 'fail');
    assert.ok(c.detail.includes('the name "Staging" wants'), c.detail);
  });
  await tt.test('registered', () => {
    const names = doctorChecks.map((d) => d.name);
    const idx = names.indexOf('environment declarations');
    assert.equal(idx, names.indexOf('host prerequisites') + 1);
    assert.equal(doctorChecks[idx]!.need, 1);
    assert.ok(readFileSync(join(repoRoot, 'skills', 'polyforge', 'verbs', 'doctor.md'), 'utf8').includes('| `environment declarations` |'));
  });
});
