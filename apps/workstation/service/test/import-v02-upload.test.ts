// carries: apps/workstation/service/import-v02-upload.ts apps/workstation/service/station.ts apps/workstation/service/session-skills.ts apps/workstation/migrate-v02/kit.mjs
// The 「数据迁移」 page's host side: 「导入」 takes the one package the owner dropped into <ws>/v02-import/, lands it
// under v02-import/<8 hex>/package/ with import.json and the import token and opens the ordinary import conversation;
// the published export skill's address and sha256; the workspace menu's 「导出」 conversation; the Bundle's import and
// export skills linked for the sessions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { presets } from '@polyforge/harness/access';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { HttpError, json } from '../http.ts';
import { conversationOptions, createImportV02Upload, exportMessage, exportTitle, importDropped, importMessage, importTitle, kitInfo,
  landPackage, packageFileName, packagePath } from '../import-v02-upload.ts';
import type { ImportV02Deps, LandInput, MigrationOptions } from '../import-v02-upload.ts';
import { EXPORT_CONTRACT, exportKit, kitUrl } from '../../migrate-v02/kit.mjs';
import { linkSessionSkills, skillTargets } from '../session-skills.ts';
import { createStation } from '../station.ts';
import type { Harness, Session, SessionInitialOptions } from '../store.ts';

type Body = Record<string, any>;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const exportName = 'pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz';
/** A package of `size` bytes whose content depends on `seed`. */
function pkg(size: number, seed = 1): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed * 7) & 0xff;
  return bytes;
}

/** This Bundle's migrate-v02 (<release>/station/migrate-v02): the export script and the export skill, the kit's source. */
async function kitSource(root: string) {
  const kit = join(root, 'station', 'migrate-v02');
  await mkdir(join(kit, 'skills', 'export-v02'), { recursive: true });
  await writeFile(join(kit, 'export-v02.mjs'), '#!/usr/bin/env node\nconsole.log("export");\n');
  await writeFile(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\nRun export-v02.mjs beside this file.\n');
  return kit;
}

/** Two registered workspaces, a fake session store, and landPackage / the 「导出」 route on them. */
async function setup(t: TestContext, { harnesses = ['pi', 'claude'], disabled = false, broken = false, defaults, root: given }:
  { harnesses?: Harness[]; disabled?: boolean; broken?: boolean; defaults?: SessionInitialOptions; root?: string } = {}) {
  const root = given ?? await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-')));
  if (!given) t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'work', 'alpha');
  const other = join(root, 'work', 'beta');
  const state = join(root, 'state');
  for (const dir of [ws, other, state]) await mkdir(dir, { recursive: true });
  const sessions: { session: Session; options?: SessionInitialOptions; prompts: string[] }[] = [];
  const deps: ImportV02Deps = {
    state,
    station: { host: '0.0.0.0', port: 30141, origin: new URL('http://127.0.0.1:4615') },
    workspaces: {
      registered: () => broken ? undefined : [{ path: ws, name: 'alpha' }, { path: other, name: 'beta' }],
      disabledAt: path => disabled && path === ws,
      scope: { pairs: async path => path === ws ? [{ workspace: ws, profile: 'default', project: 'polyforge' }] : [] },
    },
    store: {
      create(harness, cwd, options) {
        const session: Session = { id: `s${sessions.length + 1}`, harness, cwd, createdAt: Date.now(), inFlight: false };
        sessions.push({ session, options, prompts: [] });
        return session;
      },
      update(session, patch) { Object.assign(session, patch); },
    },
    available: async harness => harnesses.includes(harness),
    initialOptions: harness => harness === 'pi' ? defaults ?? { access: presets.ask } : undefined,
    prompt: (session, text) => { sessions.find(row => row.session === session)!.prompts.push(text); },
  };
  /** A package the owner dropped into <ws>/v02-import/. */
  async function drop(bytes: Buffer, name = exportName, workspace = ws) {
    await mkdir(join(workspace, 'v02-import'), { recursive: true });
    const file = join(workspace, 'v02-import', name);
    await writeFile(file, bytes);
    return file;
  }
  const land = (input: Partial<LandInput> & { file: string; bytes: Buffer }) => {
    const { bytes, ...rest } = input;
    return landPackage(deps, { workspace: ws, name: exportName, size: bytes.length, sha256: sha(bytes), ...rest });
  };
  /** A refusal as [status, code]. */
  const refusal = (promise: Promise<unknown>) => promise.then(() => assert.fail('expected a refusal'),
    (error: unknown) => { assert.ok(error instanceof HttpError, String(error)); return [error.status, error.extra.code]; });
  return { root, ws, other, state, sessions, deps, drop, land, refusal };
}

/** The routes on a plain HTTP server (the station's login check is outside it). */
async function serve(t: TestContext, deps: MigrationOptions) {
  const route = createImportV02Upload(deps);
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://station.test');
    void route.handle(req, res, url, { token: 't', verify: () => {}, origin: new URL('http://station.test') })
      .then(done => { if (!done) json(res, 404, { error: 'Not found.' }); })
      .catch(error => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
        else json(res, 500, { error: String(error) });
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Body };
  };
}

test('「导入」 lands the one package dropped into v02-import/, writes import.json and a fresh token, and opens the import conversation', async t => {
  const { ws, state, sessions, deps, drop } = await setup(t);
  const call = await serve(t, deps);
  const bytes = pkg(900 * 1024);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  await drop(bytes);
  const done = await call('POST', '/api/import-v02/import', { workspace: ws });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const packageAt = `v02-import/${pkg8}/package/${exportName}`;
  assert.equal(packagePath(digest, exportName), packageAt);
  assert.deepEqual(done.body, {
    import: { importId: digest, dir: `v02-import/${pkg8}`, importJson: `v02-import/${pkg8}/import.json`,
      package: { path: packageAt, name: exportName, size: bytes.length, sha256: digest } },
    duplicate: false,
    session: { id: 's1', title: `导入 v0.2 数据 · ${pkg8}`, harness: 'pi' },
  });

  // On disk: the package in its own directory, the dropped file gone, import.json as the import script reads it.
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8)).sort(), ['import.json', 'package']);
  assert.ok(readFileSync(join(ws, packageAt)).equals(bytes));
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  const tokenPath = join(state, 'imports', digest, 'token');
  assert.deepEqual({ ...record, createdAt: 'x' }, { format: 'pf-v02-import/1', importId: digest, createdAt: 'x',
    workspace: { path: ws, name: 'alpha' }, bindings: [{ profile: 'default', project: 'polyforge' }], dir: `v02-import/${pkg8}`,
    package: { path: packageAt, name: exportName, size: bytes.length, sha256: digest }, token: tokenPath });
  const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
  assert.deepEqual({ ...token, token: 'x', expiresAt: 0 }, { version: 1, importId: digest, token: 'x', url: 'http://127.0.0.1:30141',
    host: '127.0.0.1:4615', workspace: ws, expiresAt: 0 });
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);

  // The conversation: an ordinary session in the workspace, the default harness and options, the first message.
  assert.equal(sessions.length, 1);
  assert.deepEqual([sessions[0].session.cwd, sessions[0].session.harness, sessions[0].session.title], [ws, 'pi', importTitle(pkg8)]);
  assert.deepEqual(sessions[0].options, { access: presets.ask });
  assert.deepEqual(sessions[0].prompts, [importMessage(pkg8)]);
  assert.equal(importMessage(pkg8), `用 import-v02 skill 导入 v02-import/${pkg8}/import.json`);
  assert.equal((await call('GET', '/api/import-v02/import')).status, 405);
  assert.equal((await call('POST', '/api/import-v02/import', { workspace: ws, extra: 1 })).status, 400);
});

test('「导入」 without exactly one package in v02-import/ is refused with the directory named; hidden files, links and other names do not count', async t => {
  const { ws, other, sessions, drop, deps, refusal } = await setup(t);
  // No v02-import/ at all, then an empty one.
  assert.deepEqual(await refusal(importDropped(deps, ws)), [409, 'no-package']);
  await mkdir(join(ws, 'v02-import'));
  const none = await importDropped(deps, ws).catch((error: HttpError) => error);
  assert.ok(none instanceof HttpError);
  assert.equal(none.message, 'v02-import/ 里没有数据包：请把导出的 .tar.gz 放进去再点「导入」。');
  // Not packages: a hidden file, an empty file, another extension, a directory, a link to a package elsewhere.
  await writeFile(join(ws, 'v02-import', '.part-x.tar.gz'), pkg(10));
  await writeFile(join(ws, 'v02-import', 'empty.tar.gz'), '');
  await writeFile(join(ws, 'v02-import', 'notes.txt'), 'x');
  await mkdir(join(ws, 'v02-import', 'dir.tar.gz'));
  const elsewhere = await drop(pkg(64, 9), exportName, other);
  await symlink(elsewhere, join(ws, 'v02-import', 'link.tar.gz'));
  assert.deepEqual(await refusal(importDropped(deps, ws)), [409, 'no-package']);
  // Two packages: the owner keeps the one to import.
  await drop(pkg(100, 1), 'b.tar.gz');
  await drop(pkg(100, 2), 'a.tar.gz');
  const two = await importDropped(deps, ws).catch((error: HttpError) => error);
  assert.ok(two instanceof HttpError);
  assert.deepEqual([two.status, two.extra], [409, { code: 'several-packages', packages: ['a.tar.gz', 'b.tar.gz'] }]);
  assert.equal(two.message, 'v02-import/ 里有 2 个数据包（a.tar.gz、b.tar.gz），请只留要导入的那一个。');
  assert.equal(sessions.length, 0);
  await rm(join(ws, 'v02-import', 'b.tar.gz'));
  const landed = await importDropped(deps, ws);
  assert.equal(landed.import.package.name, 'a.tar.gz');
  assert.equal(landed.import.importId, sha(pkg(100, 2)));
  assert.equal(sessions.length, 1);
});

test('the same package dropped again keeps one copy, issues a new token and opens another conversation', async t => {
  const { ws, state, sessions, drop, deps } = await setup(t);
  const bytes = pkg(120 * 1024, 3);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  await drop(bytes);
  assert.equal((await importDropped(deps, ws)).duplicate, false);
  const token = JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token;
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  await drop(bytes, 'copy.tar.gz');
  const second = await importDropped(deps, ws);
  assert.equal(second.duplicate, true);
  assert.equal(second.import.package.path, record.package.path);
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8, 'package')), [exportName]);
  // Issuing again replaces the token (the old one stops working).
  assert.notEqual(JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token, token);
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.deepEqual(sessions.map(row => row.prompts), [[importMessage(pkg8)], [importMessage(pkg8)]]);
  // The package was deleted by hand: the next one is put back under its own name; import.json keeps its first time.
  await rm(join(ws, 'v02-import', pkg8, 'package'), { recursive: true });
  await drop(bytes, 'again.tar.gz');
  const third = await importDropped(deps, ws);
  assert.equal(third.import.package.path, `v02-import/${pkg8}/package/again.tar.gz`);
  assert.ok(readFileSync(join(ws, 'v02-import', pkg8, 'package', 'again.tar.gz')).equals(bytes));
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.equal(sessions.length, 3);
});

test('another package already holding the directory of the same first 8 hex digits is refused', async t => {
  const { ws, sessions, drop, land, refusal } = await setup(t);
  const bytes = pkg(10 * 1024, 4);
  const pkg8 = sha(bytes).slice(0, 8);
  await mkdir(join(ws, 'v02-import', pkg8), { recursive: true });
  await writeFile(join(ws, 'v02-import', pkg8, 'import.json'), JSON.stringify({ format: 'pf-v02-import/1', importId: pkg8 + 'f'.repeat(56) }));
  const file = await drop(bytes);
  assert.deepEqual(await refusal(land({ file, bytes })), [409, 'conflict']);
  await writeFile(join(ws, 'v02-import', pkg8, 'import.json'), '{ not json');
  assert.deepEqual(await refusal(land({ file, bytes })), [409, 'conflict']);
  assert.ok(existsSync(file));
  assert.equal(sessions.length, 0);
});

test('landPackage refuses an unregistered or disabled workspace, a v02-import that is not a directory, and bad input', async t => {
  const { root, ws, other, state, drop, land, refusal, deps } = await setup(t);
  const bytes = pkg(10 * 1024, 8);
  const file = await drop(bytes);
  assert.deepEqual(await refusal(land({ file, bytes, workspace: join(root, 'elsewhere') })), [404, 'workspace-missing']);
  assert.deepEqual(await refusal(land({ file, bytes, sha256: 'not-a-digest' })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, sha256: sha(bytes).toUpperCase() })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, size: 0 })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, name: 'a/b' })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, size: bytes.length - 1 })), [409, 'package-missing']);
  await symlink(state, join(other, 'v02-import'));
  assert.deepEqual(await refusal(land({ file, bytes, workspace: other })), [409, 'not-directory']);
  assert.deepEqual(await refusal(importDropped(deps, other)), [409, 'not-directory']);
  assert.deepEqual(await refusal(importDropped(deps, join(root, 'elsewhere'))), [404, 'workspace-missing']);
  assert.deepEqual(readdirSync(state), []);
  assert.ok(existsSync(file));
  await rm(ws, { recursive: true });
  assert.deepEqual(await refusal(importDropped(deps, ws)), [409, 'workspace-dir-missing']);
  const off = await setup(t, { disabled: true });
  assert.deepEqual(await off.refusal(off.land({ file: await off.drop(bytes), bytes })), [409, 'workspace-disabled']);
  const broken = await setup(t, { broken: true });
  assert.deepEqual(await broken.refusal(broken.land({ file: await broken.drop(bytes), bytes })), [503, undefined]);
  assert.equal(packageFileName('../ä b?.tar.gz'), '_ä_b_.tar.gz');
  assert.equal(packageFileName('...'), 'package');
});

test('without any harness the package and import.json stay and the answer says why; restricted profiles become confirm', async t => {
  const { ws, drop, land } = await setup(t, { harnesses: [] });
  const bytes = pkg(4096, 5);
  const landed = await land({ file: await drop(bytes), bytes });
  assert.deepEqual(landed.session, { error: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。' });
  assert.ok(existsSync(join(ws, 'v02-import', sha(bytes).slice(0, 8), 'import.json')));
  const claudeOnly = await setup(t, { harnesses: ['claude'] });
  const six = pkg(4096, 6);
  const byClaude = await claudeOnly.land({ file: await claudeOnly.drop(six), bytes: six });
  assert.equal('harness' in byClaude.session && byClaude.session.harness, 'claude');
  assert.equal(claudeOnly.sessions[0].options, undefined);
  const restricted = await setup(t, { defaults: { access: presets.workspace, requested: { model: { provider: 'p', id: 'm' } } } });
  const seven = pkg(4096, 7);
  await restricted.land({ file: await restricted.drop(seven), bytes: seven });
  assert.deepEqual(restricted.sessions[0].options, { access: presets.ask, requested: { model: { provider: 'p', id: 'm' } } });
  // Every hard point has no shell: 只读隔离, and Pi's 按需确认 (the isolated workspace asking each write) too.
  assert.deepEqual(conversationOptions({ access: presets['read-only'] }), { access: presets.ask });
  assert.deepEqual(conversationOptions({ access: { ...presets.workspace, autonomy: 'ask' } }), { access: presets.ask });
  // A soft point keeps its shell and stays.
  assert.deepEqual(conversationOptions({ access: presets.guard }), { access: presets.guard });
  assert.equal(conversationOptions(undefined), undefined);
});

test('the kit route names the published export skill this Bundle carries: its address, sha256 and size, and the contract', { timeout: 60_000 }, async t => {
  const { root, deps } = await setup(t);
  const kit = await kitSource(root);
  const call = await serve(t, { ...deps, kit });
  const answer = await call('GET', '/api/import-v02/kit');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { bytes, sha256 } = exportKit(kit);
  assert.equal(sha256, sha(bytes));
  assert.deepEqual(answer.body, { contract: 'pf-v02-export/2', kit: { url: kitUrl(sha256), sha256, size: bytes.length } });
  assert.equal(kitUrl(sha256), `https://polyforge.silgrid.ai/export-v02/${sha256}.tar`);
  // GNU tar (as in a v0.2.4 workstation) unpacks exactly the skill directory a skills directory takes.
  const out = join(root, 'out');
  await mkdir(out);
  writeFileSync(join(root, 'kit.tar'), bytes);
  execFileSync('tar', ['-xf', join(root, 'kit.tar'), '-C', out]);
  assert.deepEqual(readdirSync(out), ['export-v02']);
  assert.deepEqual(readdirSync(join(out, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs']);
  assert.equal(readFileSync(join(out, 'export-v02', 'export-v02.mjs'), 'utf8'), readFileSync(join(kit, 'export-v02.mjs'), 'utf8'));
  assert.equal(readFileSync(join(out, 'export-v02', 'SKILL.md'), 'utf8'), readFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), 'utf8'));
  // The same files give the same bytes wherever they are (the home page builds it from the source tree).
  const copy = join(root, 'copy');
  await mkdir(join(copy, 'skills', 'export-v02'), { recursive: true });
  writeFileSync(join(copy, 'export-v02.mjs'), readFileSync(join(kit, 'export-v02.mjs')));
  writeFileSync(join(copy, 'skills', 'export-v02', 'SKILL.md'), readFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md')));
  assert.equal(exportKit(copy).sha256, sha256);
  assert.equal(kitInfo(kit), kitInfo(kit));
  assert.equal((await call('POST', '/api/import-v02/kit', {})).status, 405);
  assert.equal((await call('GET', '/api/import-v02/kit?x=1')).status, 400);
  // A service without the Bundle's files (run from source): no kit, the contract all the same.
  assert.deepEqual(kitInfo(undefined), { contract: EXPORT_CONTRACT, kit: null });
  assert.deepEqual(kitInfo(join(root, 'absent')), { contract: EXPORT_CONTRACT, kit: null });
});

test('「导出」 opens an ordinary conversation in the workspace whose first message runs the export skill', async t => {
  const { ws, sessions, deps } = await setup(t);
  const call = await serve(t, deps);
  const done = await call('POST', '/api/import-v02/export', { workspace: ws });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.session, { id: 's1', title: '导出数据 · alpha', harness: 'pi' });
  assert.deepEqual([sessions[0].session.cwd, sessions[0].session.title, sessions[0].options], [ws, exportTitle('alpha'), { access: presets.ask }]);
  assert.deepEqual(sessions[0].prompts, [exportMessage(ws)]);
  assert.equal(exportMessage(ws), `用 export-v02 skill 导出当前工作空间 ${ws}`);
  assert.equal((await call('POST', '/api/import-v02/export', { workspace: '/elsewhere' })).body.code, 'workspace-missing');
  assert.equal((await call('POST', '/api/import-v02/export', { workspace: ws, extra: 1 })).status, 400);
  assert.equal((await call('GET', '/api/import-v02/export')).status, 405);
  for (const path of ['/api/import-v02/uploads', '/api/migrations']) assert.equal((await call('GET', path)).status, 404, path);
  const none = await setup(t, { harnesses: [] });
  const refused = await (await serve(t, none.deps))('POST', '/api/import-v02/export', { workspace: none.ws });
  assert.deepEqual([refused.status, refused.body.code], [503, 'no-harness']);
  const off = await setup(t, { disabled: true });
  assert.equal((await (await serve(t, off.deps))('POST', '/api/import-v02/export', { workspace: off.ws })).body.code, 'workspace-disabled');
});

test('the Bundle\'s import-v02 and export-v02 skills are linked for Claude and Pi beside the polyforge skill, and left out when absent', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-skill-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const station = join(root, 'state', 'components', 'releases', '11111111-1111-4111-8111-111111111111', 'station');
  for (const dir of ['skills/polyforge', 'skills/import-v02', 'migrate-v02/skills/export-v02']) {
    await mkdir(join(station, dir), { recursive: true });
    await writeFile(join(station, dir, 'SKILL.md'), `---\nname: ${dir.split('/').at(-1)}\n---\n`);
  }
  await mkdir(home);
  const links = await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home });
  assert.deepEqual(links, [...skillTargets(home), ...skillTargets(home, 'import-v02'), ...skillTargets(home, 'export-v02')]
    .map(target => ({ target, outcome: 'linked' })));
  for (const target of skillTargets(home, 'import-v02')) assert.equal(await readlink(target), join(station, 'skills', 'import-v02'));
  for (const target of skillTargets(home, 'export-v02')) assert.equal(await readlink(target), join(station, 'migrate-v02', 'skills', 'export-v02'));
  // A second start changes nothing; a release without the two links only the polyforge skill.
  assert.deepEqual((await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home })).map(link => link.outcome), Array(6).fill('current'));
  await rm(join(station, 'skills', 'import-v02'), { recursive: true });
  await rm(join(station, 'migrate-v02'), { recursive: true });
  assert.deepEqual((await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home })).map(link => link.target), skillTargets(home));
});

// ── through the station: the registration line, the login for every route, the session list ──

function fakeAdapter() {
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input: RuntimeInput) {
      return {
        async prompt(text: string) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          input.onEvent({ type: 'agent_settled' });
        },
        async deliver() {}, async abort() {}, async answer() {}, close() {},
      };
    },
  };
  return { adapter, prompts };
}

test('through the station: every migration route needs the login; 「导入」 and 「导出」 conversations are in the session list', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-station-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  const ws = join(workspace, 'alpha');
  await mkdir(ws, { recursive: true });
  await mkdir(state);
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: ws, name: 'alpha', addedAt: '2026-12-03T00:00:00.000Z' }] }), { mode: 0o600 });
  const origin = 'http://127.0.0.1:30199';
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const { adapter, prompts } = fakeAdapter();
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const base = `http://127.0.0.1:${(station.server.address() as AddressInfo).port}`;
  // Node's fetch forbids setting Host; the station answers by Host, so send through node:http.
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer | string) =>
    new Promise<{ status: number; body: Body; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = request(base + path, { method, headers: { host: '127.0.0.1:30199', origin, ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const json = { 'content-type': 'application/json' };
  assert.equal((await raw('POST', '/api/import-v02/export', json, JSON.stringify({ workspace: ws }))).status, 401);
  assert.equal((await raw('POST', '/api/import-v02/import', json, JSON.stringify({ workspace: ws }))).status, 401);
  assert.equal((await raw('GET', '/api/import-v02/kit', {})).status, 401);
  const login = await raw('POST', '/api/web-auth', json, JSON.stringify({ password: 'fixture only' }));
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  assert.equal((await raw('GET', '/api/migrations', { cookie })).status, 404);
  // Run from source: no Bundle beside the polyforge skill, so no published kit to name.
  assert.deepEqual((await raw('GET', '/api/import-v02/kit', { cookie })).body, { contract: 'pf-v02-export/2', kit: null });
  await mkdir(join(ws, 'v02-import'));
  await writeFile(join(ws, 'v02-import', 'pf-v02-export-x.tar.gz'), pkg(2048, 11));
  const imported = await raw('POST', '/api/import-v02/import', { ...json, cookie }, JSON.stringify({ workspace: ws }));
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const exported = await raw('POST', '/api/import-v02/export', { ...json, cookie }, JSON.stringify({ workspace: ws }));
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  for (let i = 0; i < 100 && prompts.length < 2; i++) await delay(20);
  const listed = (await raw('GET', '/api/sessions', { cookie })).body;
  const row = (id: string) => listed.sessions.find((item: Body) => item.id === id);
  const pkg8 = sha(pkg(2048, 11)).slice(0, 8);
  assert.deepEqual([row(imported.body.session.id)?.name, row(imported.body.session.id)?.workspace], [`导入 v0.2 数据 · ${pkg8}`, ws]);
  assert.deepEqual([row(exported.body.session.id)?.name, row(exported.body.session.id)?.workspace], ['导出数据 · alpha', ws]);
  assert.deepEqual(prompts.sort(), [`用 export-v02 skill 导出当前工作空间 ${ws}`, `用 import-v02 skill 导入 v02-import/${pkg8}/import.json`].sort());
});
