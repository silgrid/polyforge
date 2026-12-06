// carries: apps/workstation/service/import-v02-upload.ts apps/workstation/service/station.ts apps/workstation/service/session-skills.ts
// Landing a v0.2 export package for the 「数据迁移」 panel (lanes/D29/MIGX-LAND/interface.md): landPackage moves a
// verified package into <ws>/v02-import/<8 hex>/package/ (or takes one already placed there), writes import.json and
// the import token and opens the ordinary import conversation; the free-space check; the export kit's bytes; the
// workspace menu's 「导出」 conversation; the Bundle's import and export skills linked for the sessions. The dev.28
// browser upload and its kit route are gone.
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
import { checkSpace, conversationOptions, createImportV02Upload, exportKit, exportMessage, exportTitle, guideText, importMessage, importTitle,
  kitFile, landPackage, packageFileName, packagePath } from '../import-v02-upload.ts';
import type { ImportV02Deps, LandInput } from '../import-v02-upload.ts';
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
  // The Bundle's own guide (the 「数据迁移」 page's step ① too).
  await writeFile(join(kit, 'export-guide.json'), readFileSync(new URL('../../migrate-v02/export-guide.json', import.meta.url)));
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
  /** A finished transfer: `bytes` at <ws>/v02-import/.part-<tag>, as the migration's stream leaves it. */
  async function part(bytes: Buffer, tag = 'a', workspace = ws) {
    await mkdir(join(workspace, 'v02-import'), { recursive: true });
    const file = join(workspace, 'v02-import', `.part-${tag}`);
    await writeFile(file, bytes);
    return file;
  }
  const land = (input: Partial<LandInput> & { file: string; bytes: Buffer }) => {
    const { bytes, ...rest } = input;
    return landPackage(deps, { workspace: ws, name: exportName, size: bytes.length, sha256: sha(bytes), ...rest });
  };
  /** landPackage's refusal as [status, code]. */
  const refusal = (promise: Promise<unknown>) => promise.then(() => assert.fail('expected a refusal'),
    (error: unknown) => { assert.ok(error instanceof HttpError, String(error)); return [error.status, error.extra.code]; });
  return { root, ws, other, state, sessions, deps, part, land, refusal };
}

/** The 「导出」 route on a plain HTTP server (the station's login check is outside it). */
async function serve(t: TestContext, deps: ImportV02Deps) {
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

test('landPackage moves a finished transfer into place, writes import.json and a fresh token, and opens the import conversation', async t => {
  const { ws, state, sessions, part, land } = await setup(t);
  const bytes = pkg(900 * 1024);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  const landed = await land({ file: await part(bytes), bytes });
  const packageAt = `v02-import/${pkg8}/package/${exportName}`;
  assert.equal(packagePath(digest, exportName), packageAt);
  assert.deepEqual(landed, {
    import: { importId: digest, dir: `v02-import/${pkg8}`, importJson: `v02-import/${pkg8}/import.json`,
      package: { path: packageAt, name: exportName, size: bytes.length, sha256: digest } },
    duplicate: false,
    session: { id: 's1', title: `导入 v0.2 数据 · ${pkg8}`, harness: 'pi' },
  });

  // On disk: the package in its own directory, the transfer's file gone, import.json as MIG-UP/interface.md §2 says.
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8)).sort(), ['import.json', 'package']);
  assert.ok(readFileSync(join(ws, packageAt)).equals(bytes));
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  const tokenPath = join(state, 'imports', digest, 'token');
  assert.deepEqual({ ...record, createdAt: 'x' }, { format: 'pf-v02-import/1', importId: digest, createdAt: 'x',
    workspace: { path: ws, name: 'alpha' }, bindings: [{ profile: 'default', project: 'polyforge' }], dir: `v02-import/${pkg8}`,
    package: { path: packageAt, name: exportName, size: bytes.length, sha256: digest }, token: tokenPath });
  // The token as V-SESS issues it (MIG-VSESS/interface.md §1).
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
});

test('placed: a package the transfer already put under <ws>/v02-import/<8 hex>/package/ stays where it is', async t => {
  const { ws, state, sessions, land, refusal, part } = await setup(t);
  const bytes = pkg(64 * 1024, 2);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  const at = join(ws, packagePath(digest, exportName));
  await mkdir(join(ws, 'v02-import', pkg8, 'package'), { recursive: true });
  writeFileSync(at, bytes);
  // Not landed: outside the package directory, missing, a link, or not the size the transfer verified.
  assert.deepEqual(await refusal(land({ file: await part(bytes), bytes, placed: true })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file: join(ws, 'v02-import', pkg8, 'package', 'gone.tar.gz'), bytes, placed: true })), [409, 'package-missing']);
  await symlink(at, join(ws, 'v02-import', pkg8, 'package', 'link.tar.gz'));
  assert.deepEqual(await refusal(land({ file: join(ws, 'v02-import', pkg8, 'package', 'link.tar.gz'), bytes, placed: true })), [409, 'package-missing']);
  assert.deepEqual(await refusal(land({ file: at, bytes, size: bytes.length + 1, placed: true })), [409, 'package-missing']);
  assert.equal(existsSync(join(ws, 'v02-import', pkg8, 'import.json')), false);
  assert.equal(sessions.length, 0);

  const landed = await land({ file: at, bytes, placed: true });
  assert.deepEqual(landed.import.package, { path: `v02-import/${pkg8}/package/${exportName}`, name: exportName, size: bytes.length, sha256: digest });
  assert.equal(landed.duplicate, false);
  assert.ok(readFileSync(at).equals(bytes));
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8, 'package')).sort(), ['link.tar.gz', exportName]);
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).package.path, landed.import.package.path);
  assert.ok(existsSync(join(state, 'imports', digest, 'token')));
  assert.deepEqual(sessions.map(row => row.prompts), [[importMessage(pkg8)]]);
  // 「导入」 again on the same placed package: a new token and a new conversation, the file untouched.
  const again = await land({ file: at, bytes, placed: true });
  assert.equal(again.duplicate, true);
  assert.ok(readFileSync(at).equals(bytes));
  assert.equal(sessions.length, 2);
});

test('the same package landed again keeps one copy, issues a new token and opens another conversation', async t => {
  const { ws, state, sessions, part, land } = await setup(t);
  const bytes = pkg(120 * 1024, 3);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  assert.equal((await land({ file: await part(bytes, 'a'), bytes })).duplicate, false);
  const token = JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token;
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  const second = await land({ file: await part(bytes, 'b'), bytes, name: 'copy.tar.gz' });
  assert.equal(second.duplicate, true);
  assert.equal(second.import.package.path, record.package.path);
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8, 'package')), [exportName]);
  // V-SESS: issuing again replaces the token (the old one stops working).
  assert.notEqual(JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token, token);
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.deepEqual(sessions.map(row => row.prompts), [[importMessage(pkg8)], [importMessage(pkg8)]]);
  // The package was deleted by hand: the next one is put back under its own name; import.json keeps its first time.
  await rm(join(ws, 'v02-import', pkg8, 'package'), { recursive: true });
  const third = await land({ file: await part(bytes, 'c'), bytes, name: 'again.tar.gz' });
  assert.equal(third.import.package.path, `v02-import/${pkg8}/package/again.tar.gz`);
  assert.ok(readFileSync(join(ws, 'v02-import', pkg8, 'package', 'again.tar.gz')).equals(bytes));
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.equal(sessions.length, 3);
});

test('another package already holding the directory of the same first 8 hex digits is refused', async t => {
  const { ws, sessions, part, land, refusal } = await setup(t);
  const bytes = pkg(10 * 1024, 4);
  const pkg8 = sha(bytes).slice(0, 8);
  await mkdir(join(ws, 'v02-import', pkg8), { recursive: true });
  await writeFile(join(ws, 'v02-import', pkg8, 'import.json'), JSON.stringify({ format: 'pf-v02-import/1', importId: pkg8 + 'f'.repeat(56) }));
  const file = await part(bytes);
  assert.deepEqual(await refusal(land({ file, bytes })), [409, 'conflict']);
  await writeFile(join(ws, 'v02-import', pkg8, 'import.json'), '{ not json');
  assert.deepEqual(await refusal(land({ file, bytes })), [409, 'conflict']);
  assert.ok(existsSync(file));
  assert.equal(sessions.length, 0);
});

test('landPackage refuses an unregistered or disabled workspace, a v02-import that is not a directory, and bad input', async t => {
  const { root, other, state, part, land, refusal } = await setup(t);
  const bytes = pkg(10 * 1024, 8);
  const file = await part(bytes);
  assert.deepEqual(await refusal(land({ file, bytes, workspace: join(root, 'elsewhere') })), [404, 'workspace-missing']);
  assert.deepEqual(await refusal(land({ file, bytes, sha256: 'not-a-digest' })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, sha256: sha(bytes).toUpperCase() })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, size: 0 })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, name: 'a/b' })), [400, undefined]);
  assert.deepEqual(await refusal(land({ file, bytes, size: bytes.length - 1 })), [409, 'package-missing']);
  await symlink(state, join(other, 'v02-import'));
  assert.deepEqual(await refusal(land({ file, bytes, workspace: other })), [409, 'not-directory']);
  assert.deepEqual(readdirSync(state), []);
  assert.ok(existsSync(file));
  const off = await setup(t, { disabled: true });
  assert.deepEqual(await off.refusal(off.land({ file: await off.part(bytes), bytes })), [409, 'workspace-disabled']);
  const broken = await setup(t, { broken: true });
  assert.deepEqual(await broken.refusal(broken.land({ file: await broken.part(bytes), bytes })), [503, undefined]);
});

test('without any harness the package and import.json stay and the answer says why; restricted profiles become confirm', async t => {
  const { ws, part, land } = await setup(t, { harnesses: [] });
  const bytes = pkg(4096, 5);
  const landed = await land({ file: await part(bytes), bytes });
  assert.deepEqual(landed.session, { error: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。' });
  assert.ok(existsSync(join(ws, 'v02-import', sha(bytes).slice(0, 8), 'import.json')));
  const claudeOnly = await setup(t, { harnesses: ['claude'] });
  const six = pkg(4096, 6);
  const byClaude = await claudeOnly.land({ file: await claudeOnly.part(six), bytes: six });
  assert.equal('harness' in byClaude.session && byClaude.session.harness, 'claude');
  assert.equal(claudeOnly.sessions[0].options, undefined);
  const restricted = await setup(t, { defaults: { access: presets.workspace, requested: { model: { provider: 'p', id: 'm' } } } });
  const seven = pkg(4096, 7);
  await restricted.land({ file: await restricted.part(seven), bytes: seven });
  assert.deepEqual(restricted.sessions[0].options, { access: presets.ask, requested: { model: { provider: 'p', id: 'm' } } });
  // Every hard point has no shell: 只读隔离, and dev.30's Pi 按需确认 (the isolated workspace asking each write) too.
  assert.deepEqual(conversationOptions({ access: presets['read-only'] }), { access: presets.ask });
  assert.deepEqual(conversationOptions({ access: { ...presets.workspace, autonomy: 'ask' } }), { access: presets.ask });
  // A soft point keeps its shell and stays.
  assert.deepEqual(conversationOptions({ access: presets.guard }), { access: presets.guard });
  assert.equal(conversationOptions(undefined), undefined);
});

test('checkSpace: the rest of the transfer, the import\'s own copy and 1 GiB headroom; no cap on the package size', async () => {
  const free = (bytes: number) => async () => bytes;
  // 1.5 GiB needs 1.5 (transfer) + 1.5 (import) + 1 GiB headroom: more than the 3 GiB free.
  const refused = await checkSpace('/x', 1.5 * 1024 ** 3, 0, free(3 * 1024 ** 3)).then(() => undefined, (error: unknown) => error);
  assert.ok(refused instanceof HttpError);
  assert.deepEqual([refused.status, refused.extra], [507, { code: 'no-space', needed: 4 * 1024 ** 3, free: 3 * 1024 ** 3 }]);
  assert.equal(refused.message, '磁盘空间不足：传输并导入这个包约需 4.0 GiB，这个工作空间只剩 3.0 GiB。');
  // What already arrived no longer counts; 512 MiB fits; a 100 GiB package only needs the room (dev.28 capped at 20 GiB).
  await checkSpace('/x', 1.5 * 1024 ** 3, 1024 ** 3, free(3 * 1024 ** 3));
  await checkSpace('/x', 512 * 1024 ** 2, 0, free(3 * 1024 ** 3));
  await checkSpace('/x', 100 * 1024 ** 3, 0, free(202 * 1024 ** 3));
  assert.equal(packageFileName('../ä b?.tar.gz'), '_ä_b_.tar.gz');
  assert.equal(packageFileName('...'), 'package');
});

test('the export kit: the Bundle\'s script, skill and guide (使用说明.txt) as export-v02/ in a tar.gz, made once per directory', { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-kit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const kit = await kitSource(root);
  const made = await exportKit(kit);
  assert.ok(made);
  assert.equal(made.sha256, sha(made.bytes));
  assert.equal(kitFile, 'export-v02-kit.tar.gz');
  // GNU tar (as in the v0.2.4 image) unpacks exactly the three files under export-v02/.
  const out = join(root, 'out');
  await mkdir(out);
  writeFileSync(join(root, kitFile), made.bytes);
  execFileSync('tar', ['-xzf', join(root, kitFile), '-C', out]);
  assert.deepEqual(readdirSync(join(out, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs', '使用说明.txt']);
  // 使用说明.txt is the guide's every word: each old environment's numbered steps and commands, the page's words for the sha256.
  const guide = JSON.parse(readFileSync(join(kit, 'export-guide.json'), 'utf8'));
  const text = readFileSync(join(out, 'export-v02', '使用说明.txt'), 'utf8');
  assert.equal(text, guideText(guide));
  assert.equal(guide.environments.length, 3);
  for (const environment of guide.environments) {
    assert.ok(text.includes(`【${environment.label}】`), environment.label);
    environment.steps.forEach((step: { text: string; code?: string; hint?: string }, at: number) => {
      assert.ok(text.includes(`${at + 1}. ${step.text.replaceAll('{file}', kitFile)}`), step.text);
      if (step.code) assert.ok(text.includes(`   ${step.code.replaceAll('{file}', kitFile).replaceAll('{sha256}', guide.sha256)}`), step.code);
      if (step.hint) assert.ok(text.includes(`   ${step.hint}`), step.hint);
    });
    for (const note of environment.notes) assert.ok(text.includes(`· ${note}`), note);
  }
  assert.doesNotMatch(text, /\{(?:file|sha256)\}|工作站|客户端|宿主机|Cell/);
  // The manual way only (polyforge#319): the page has no step ① and no 「我已导出」 any more; back on the page it is 「重新查找」.
  assert.doesNotMatch(text, /第 ①|我已导出|已装，可跳过/);
  assert.match(text, /「重新查找」/);
  // v0.2.4: Pi Web's file browser uploads only into a session's working directory (dev.29 pi-web lib/file-access.ts), so the
  // kit goes into the workspace being exported, and is deleted there once unpacked (else it would be exported with it).
  const [v024, bare] = guide.environments;
  assert.equal(v024.steps[0].text, '在旧环境的 Pi Web 文件浏览器里，把导出工具上传到要导出的那个工作空间。');
  assert.equal(v024.steps[1].code, '工作空间里有 {file}，sha256 应为 {sha256}。请核对，一致就解压到 /root/.pi/agent/skills/'
    + '（应得到 export-v02/SKILL.md 和 export-v02.mjs），解压后把工作空间里的这个压缩包删掉，不一致就停下告诉我。');
  assert.doesNotMatch(JSON.stringify(v024), /上传到 \/root|家目录下有/);
  assert.equal(bare.steps[0].code, 'scp {file} 用户@机器:~/');
  assert.equal(readFileSync(join(out, 'export-v02', 'export-v02.mjs'), 'utf8'), readFileSync(join(kit, 'export-v02.mjs'), 'utf8'));
  assert.equal(readFileSync(join(out, 'export-v02', 'SKILL.md'), 'utf8'), readFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), 'utf8'));
  // The Bundle's files never change under a running station: the same bytes every time.
  assert.equal(await exportKit(kit), made);
  // A service without the Bundle's files (run from source): no kit.
  assert.equal(await exportKit(undefined), undefined);
  assert.equal(await exportKit(join(root, 'absent')), undefined);
});

test('「导出」 opens an ordinary conversation in the workspace whose first message runs the export skill; the dev.28 upload and kit routes are gone', async t => {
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
  for (const path of ['/api/import-v02/uploads', `/api/import-v02/uploads/${'a'.repeat(32)}`, '/api/import-v02/kit']) {
    assert.equal((await call('GET', path)).status, 404, path);
  }
  assert.equal((await call('POST', '/api/import-v02/uploads', { workspace: ws, name: exportName, size: 1, lastModified: 1 })).status, 404);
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

test('through the station: 「导出」 needs the login and its conversation is in the session list; the upload and kit routes answer 404', async t => {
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
  const login = await raw('POST', '/api/web-auth', json, JSON.stringify({ password: 'fixture only' }));
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  const upload = JSON.stringify({ workspace: ws, name: 'export.tar.gz', size: 10, lastModified: 1 });
  assert.equal((await raw('POST', '/api/import-v02/uploads', { ...json, cookie }, upload)).status, 404);
  assert.equal((await raw('GET', '/api/import-v02/kit', { cookie })).status, 404);
  const exported = await raw('POST', '/api/import-v02/export', { ...json, cookie }, JSON.stringify({ workspace: ws }));
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  for (let i = 0; i < 100 && prompts.length < 1; i++) await delay(20);
  const listed = (await raw('GET', '/api/sessions', { cookie })).body;
  const row = listed.sessions.find((item: Body) => item.id === exported.body.session.id);
  assert.deepEqual([row?.name, row?.workspace], ['导出数据 · alpha', ws]);
  assert.deepEqual(prompts, [`用 export-v02 skill 导出当前工作空间 ${ws}`]);
});
