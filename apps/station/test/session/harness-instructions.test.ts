// carries: packages/session/src/harness-instructions.ts apps/station/src/station.ts apps/station/src/faces/settings.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createClaudeAdapter, createPiAdapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';

/** A HOME of the test's own: the files are `<home>/.claude/AGENTS.md` (with the `CLAUDE.md` that imports it) and `<home>/.pi/agent/<name>`. */
async function isolated(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-instructions-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([home, state, workspace].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const claudeDir = join(home, '.claude');
  const piDir = join(home, '.pi', 'agent');
  return { root, home, state, workspace, claudeDir, piDir, claudeFile: join(claudeDir, 'AGENTS.md'), claudeMd: join(claudeDir, 'CLAUDE.md'), piFile: join(piDir, 'AGENTS.md') };
}

test('the station route needs the host login, which a step agent never holds, and takes no query', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const password = 'synthetic workstation password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: fx.state, PF_STATION_WORKSPACE: fx.workspace });
  const station = createStation({ config, adapters: { pi: createPiAdapter(), claude: createClaudeAdapter(() => undefined, fx.state) } });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const bound = station.server.address();
  assert.ok(bound && typeof bound === 'object');
  config.origin.port = String(bound.port);
  const url = new URL('/api/settings/harness-instructions', config.origin);
  const post = (body: object | string, headers: Record<string, string> = {}, target = url) => fetch(target, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  // A step agent has no host login cookie; a bearer of its own is no login either.
  const save = { harness: 'claude', content: 'from a step', version: 'missing' };
  for (const headers of [{}, { authorization: 'Bearer synthetic-step-token' }] as Record<string, string>[]) {
    assert.equal((await fetch(url, { headers })).status, 401);
    assert.equal((await post(save, headers)).status, 401);
  }
  await assert.rejects(lstat(fx.claudeFile));

  const login = await post({ password }, {}, new URL('/api/web-auth', config.origin));
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const read = await fetch(url, { headers: { cookie } });
  assert.equal(read.status, 200);
  const before = await read.json() as { claude: { version: string } };
  const saved = await post({ ...save, content: 'from the page', version: before.claude.version }, { cookie });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { claude: { content: string } }).claude.content, 'from the page');
  assert.equal(await readFile(fx.claudeFile, 'utf8'), 'from the page');
  assert.equal(await readFile(fx.claudeMd, 'utf8'), '@AGENTS.md\n');
  assert.equal((await post({ ...save, version: before.claude.version }, { cookie })).status, 409);
  const beforeAgy = await (await fetch(url, { headers: { cookie } })).json() as { antigravity: { file: string; version: string } };
  assert.equal(beforeAgy.antigravity.file, '~/.gemini/AGENTS.md');
  const savedAgy = await post({ harness: 'antigravity', content: 'agy rules', version: beforeAgy.antigravity.version }, { cookie });
  assert.equal(savedAgy.status, 200);
  assert.equal(await readFile(join(fx.home, '.gemini', 'AGENTS.md'), 'utf8'), 'agy rules');
  assert.equal((await fetch(new URL('?harness=pi', url), { headers: { cookie } })).status, 400);
  assert.equal((await fetch(url, { method: 'DELETE', headers: { cookie } })).status, 405);
  assert.equal((await post({ ...save, content: 'x'.repeat(2 * 1024 * 1024) }, { cookie })).status, 413);
});
