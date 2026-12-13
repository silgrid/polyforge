// carries: packages/host/src/git-identity.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../../../packages/session/index.ts';
import { readConfig } from '../../../../packages/settings/index.ts';
import { createStation } from '../../src/station.ts';
import type { createGitIdentity } from '../../../../packages/host/index.ts';

type GitIdentityStatus = Awaited<ReturnType<ReturnType<typeof createGitIdentity>['read']>>;
const T = { timeout: 60_000 };
const noreply = '1234+owner@users.noreply.github.com';
/** The owner's hand-written configuration, as described for the acceptance (comments, odd spacing and all). */
const ownerSample = [
  '# my git config',
  '[user]',
  '\tname = Owner Name',
  `\temail = ${noreply}`,
  '[credential "https://github.com"]',
  '\thelper = ',
  '\thelper = !/usr/bin/gh auth git-credential',
  '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]',
  '    path = ~/.gitconfig-gmicloud',
  '[includeIf "hasconfig:remote.*.url:git@github.com:GMISWE/**"]',
  '    path = ~/.gitconfig-gmicloud',
  '',
].join('\n');

async function home(t: TestContext, gitconfig?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-git-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'home');
  await mkdir(dir);
  if (gitconfig !== undefined) await writeFile(join(dir, '.gitconfig'), gitconfig);
  return { root, home: dir, file: join(dir, '.gitconfig') };
}

test('the station serves the route to a signed-in page', T, async t => {
  const h = await home(t, ownerSample);

  const previousHome = process.env.HOME;
  process.env.HOME = h.home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await mkdir(join(h.root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(h.root, 'workspace'),
    PF_STATION_STATE: join(h.root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, undefined,
    { proc: join(h.root, 'proc'), cgroup: join(h.root, 'cgroup') });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Record<string, unknown>; cookie: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await api('/api/settings/git-identity')).code, 401);
  assert.equal((await api('/api/settings/git-identity', '', { action: 'default', name: 'X', email: 'x@example.com' })).code, 401);
  const { cookie } = await api('/api/web-auth', '', { password });
  const read = await api('/api/settings/git-identity', cookie);
  assert.equal(read.code, 200);
  assert.deepEqual((read.body as GitIdentityStatus).default, { name: 'Owner Name', email: noreply });
  assert.equal((await api('/api/settings/git-identity?x=1', cookie)).code, 400);
  const added = await api('/api/settings/git-identity', cookie, { action: 'add', remote: 'gitlab.example.com', email: 'a@example.com' });
  assert.equal(added.code, 200);
  assert.equal((added.body as GitIdentityStatus).rules[0].remote, 'gitlab.example.com');
  assert.ok((await readFile(h.file, 'utf8')).startsWith(ownerSample));
});
