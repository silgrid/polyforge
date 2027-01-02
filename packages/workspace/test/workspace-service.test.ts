import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFile } from '@polyforge/settings';
import { PfRefusal } from '@polyforge/contract/host';
import { createWorkspaces, workspaces } from '../src/index.ts';

const user = { kind: 'user' } as const;
const signal = new AbortController().signal;
const change = (body: Record<string, unknown>, verify = () => {}) => ({ body, verify });
async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'registry-')));
  t.after(() => rmSync(base, { recursive: true }));
  const root = join(base, 'root'), state = join(base, 'state'), path = join(base, 'repo'), second = join(base, 'second');
  for (const dir of [root, state, path, second]) mkdirSync(dir);
  const config = join(base, 'config.toml');
  const file = configFile(config);
  const hubs = ['default', 'other'];
  for (const hub of hubs) await file.update({ hub }, { server: 'https://example.invalid' }, file.read({ hub }));
  const reloads: string[] = [];
  const hooks = { reads: 0, busy: [] as string[], stop: async () => {}, check: async (_name: string) => {} };
  const start = (extra: { platform?: NodeJS.Platform; home?: string } = {}) => createWorkspaces({ root, state,
    activity: { busy: () => hooks.busy, sessions: () => 2, stop: () => hooks.stop() }, ...extra, source: {
    file, resolvePath: dir => existsSync(dir) ? realpathSync(dir) : dir,
    registry: async () => { hooks.reads++; return hubs.map(profile => ({ profile, state: 'serving' as const })); },
    reload: async profile => { reloads.push(profile); }, check: async () => {},
    project: async (_, name) => hooks.check(name), projects: async () => ({ items: [] }),
  } });
  const service = start();
  const register = (at = path) => service.register(user, change({ path: at }), signal);
  const hash = async (profile = 'default') => (await service.list(user, {}, signal)).cells.find(c => c.profile === profile)!.configHash!;
  const bind = async (at: string, projects: string[], profile = 'default', extra = {}) => service.bind(user,
    change({ path: at, projects, profile, expectHash: await hash(profile), ...extra }), signal);
  return { base, config, file, path, second, start, service, hooks, reloads, register, hash, bind };
}

test('registration checks the live login after reading mappings and preserves disabled workspace scope', async t => {
  const { base, path, service, hooks, file, register, bind, reloads } = await fixture(t);
  await assert.rejects(service.register(user, change({ path }, () => { if (hooks.reads) throw new Error('ended'); }), signal), /ended/);
  assert.equal(service.workspaceOf(path), undefined);
  assert.equal(existsSync(join(path, 'scratch')), false);
  const alias = join(base, 'alias');
  symlinkSync(path, alias);
  await register(alias);
  assert.equal(file.read().workspace[path].name, 'repo');
  assert.equal(workspaces(file).resolve(join(alias, 'www'))?.path, path);
  assert.equal(service.workspaceOf(join(alias, 'www')), path);
  for (const name of ['scratch/tasks', 'scratch/raw', 'scratch/sessions', 'scratch/keep', 'www', 'AGENTS.md']) assert.ok(existsSync(join(path, name)));
  await assert.rejects(register(), { code: 'HTTP-409' });
  await assert.rejects(register(join(path, 'www')), { code: 'HTTP-409' });
  await assert.rejects(register(join(base, 'state')), { code: 'HTTP-403' });
  await bind(path, ['lib']);
  await service.patch(user, change({ path, disabled: true }), signal);
  assert.equal(service.disabledAt(path), true);
  assert.equal(service.workspaceOf(join(path, 'sub')), path);
  assert.equal(workspaces(file).resolve(path), undefined);
  assert.deepEqual(await service.scope.pairs(path), [{ workspace: path, profile: 'default', project: 'lib' }]);
  await assert.rejects(service.scope.pairs(join(base, 'other')), { code: 'HTTP-404' });
  assert.deepEqual(reloads, ['default', 'default']);
});

test('a stale binding or changed project while checking access cannot overwrite the workspace section', async t => {
  const { path, file, service, hooks, register, bind, hash, reloads } = await fixture(t);
  await register();
  const first = await bind(path, ['lib']);
  assert.equal(first.configHash, await hash());
  const ws = workspaces(file);
  assert.deepEqual(ws.read(path).value?.project?.lib, { hub: 'default' });
  await ws.rename(path, 'Renamed', ws.read(path));
  await assert.rejects(bind(path, [], 'default', { expectHash: first.configHash }), { code: 'HTTP-409' });
  hooks.check = async () => { await ws.rename(path, 'Changed', ws.read(path)); };
  await assert.rejects(bind(path, ['more']), { code: 'HTTP-409' });
  assert.equal(ws.read(path).value?.name, 'Changed');
  assert.deepEqual(ws.read(path).value?.project?.lib, { hub: 'default' });
  assert.equal(ws.read(path).value?.project?.more, undefined);
  assert.deepEqual(reloads, ['default']);
  await assert.rejects(service.bind(user, change({ path, profile: 'default', projects: ['a', 'a'], expectHash: await hash() }), signal), { code: 'HTTP-400' });
});

test('release moves only the selected projects, preserving other hubs and retained settings', async t => {
  const { path, second, file, service, register, bind } = await fixture(t);
  await register(); await register(second);
  await bind(path, ['lib', 'keep']);
  await bind(path, ['extra'], 'other');
  const ws = workspaces(file);
  await assert.rejects(bind(second, ['lib']), { code: 'HTTP-409' });
  await assert.rejects(bind(path, ['keep'], 'other'), { code: 'HTTP-409' });
  await bind(second, ['lib'], 'default', { release: [path] });
  assert.deepEqual(await service.scope.pairs(path), [
    { workspace: path, profile: 'default', project: 'keep' }, { workspace: path, profile: 'other', project: 'extra' },
  ]);
  assert.deepEqual(ws.read(path).value?.project?.keep, { hub: 'default' });
  await bind(path, []);
  assert.deepEqual(Object.keys(ws.read(path).value!.project!), ['extra']);
  assert.equal(ws.read(second).value?.project?.lib.hub, 'default');
});

test('unreadable projects, expired logins and concurrent writers leave mappings unchanged', async t => {
  const { service, hooks, register, path, file, bind, hash } = await fixture(t);
  await register();
  const before = file.read({ workspace: path });
  const seen: string[] = [];
  hooks.check = async name => {
    seen.push(name);
    if (name === 'bad') throw new PfRefusal('get', { detail: 'bad', code: 'DAEMON-404', declined: true });
  };
  await assert.rejects(bind(path, ['bad', 'ok']), { code: 'HTTP-422' });
  assert.deepEqual(seen, ['bad', 'ok']);
  hooks.check = async () => {
    await assert.rejects(service.patch(user, change({ path, disabled: true }), signal), { code: 'HTTP-409' });
  };
  await assert.rejects(service.bind(user, change({ path, profile: 'default', projects: ['ok'], expectHash: await hash() },
    () => { throw new Error('expired'); }), signal), /expired/);
  assert.deepEqual(file.read({ workspace: path }), before);
});

test('binding CAS covers a concurrent raw workspace edit even without a value change', async t => {
  const { service, register, path, config, hash } = await fixture(t);
  await register();
  const expectHash = await hash();
  const edited = readFileSync(config, 'utf8').replace('name = "repo"', 'name = "repo" # edited');
  writeFileSync(config, edited);
  await assert.rejects(service.bind(user, change({ path, profile: 'default', projects: ['ok'], expectHash }), signal), { code: 'HTTP-409' });
  assert.equal(readFileSync(config, 'utf8'), edited);
});

test('rename, order and removed session names persist; deregistration never deletes files and respects busy sessions', async t => {
  const { path, second, start, file, service, hooks, register, bind, reloads } = await fixture(t);
  await register(); await register(second); await bind(path, ['lib']);
  await service.patch(user, change({ path, name: 'New' }), signal);
  await service.patch(user, change({ order: [second, path] }), signal);
  assert.deepEqual(start().registered()?.map(row => row.name), ['second', 'New']);
  hooks.busy = ['busy'];
  await assert.rejects(service.deregister(user, change({ path }), signal), { code: 'HTTP-409' });
  assert.ok(file.read().workspace[path]);
  hooks.busy = [];
  hooks.stop = async () => { throw new Error('still running'); };
  await assert.rejects(service.deregister(user, change({ path }), signal), /still running/);
  assert.ok(file.read().workspace[path]);
  assert.equal(start().deletedAt(path), undefined);
  hooks.stop = async () => {};
  assert.deepEqual(await service.deregister(user, change({ path }), signal), { deregistered: true, sessions: 2 });
  assert.equal(file.read().workspace[path], undefined);
  assert.deepEqual(reloads, ['default', 'default']);
  assert.ok(existsSync(join(path, 'AGENTS.md')));
  assert.equal(start().deletedAt(join(path, 'www')), 'New');
  await register();
  assert.equal(start().deletedAt(path), undefined);
});

test('config corruption is never treated as an empty registry or overwritten', async t => {
  const { path, config, service, register } = await fixture(t);
  writeFileSync(config, '[workspace.');
  await assert.rejects(service.list(user, {}, signal), { code: 'HTTP-503' });
  await assert.rejects(register(), { code: 'HTTP-503' });
  assert.equal(service.registered(), undefined);
  assert.equal(readFileSync(config, 'utf8'), '[workspace.');
  assert.equal(existsSync(join(path, 'AGENTS.md')), false);
});

test('shared verdicts report protected roots, registration nesting and mac home', async t => {
  const { base, path, service, register, file, start } = await fixture(t);
  await register();
  const group = join(base, 'group'), child = join(group, 'child');
  mkdirSync(child, { recursive: true });
  await register(child);
  assert.equal(service.protectedReason('/'), 'root');
  assert.equal(service.protectedReason(join(base, 'state')), 'host-state');
  assert.deepEqual(service.verdict(path), { state: 'registered', workspace: { path, name: 'repo' } });
  assert.deepEqual(service.verdict(join(path, 'www')), { state: 'inside-registered', workspace: { path, name: 'repo' } });
  assert.deepEqual(service.verdict(group), { state: 'contains-registered', workspaces: [{ path: child, name: 'child' }] });
  await service.patch(user, change({ path: child, disabled: true }), signal);
  assert.equal(service.verdict(child).state, 'registered');
  assert.deepEqual([service.blockedInsideProtected('/proc'), service.blockedInsideProtected('/proc/1'),
    service.blockedInsideProtected(join(base, 'state', 'x'))], [false, true, true]);
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  t.after(() => rmSync(outside, { recursive: true }));
  const mac = start({ platform: 'darwin', home: base });
  assert.equal(mac.protectedReason(outside), 'mac-home');
  assert.equal(mac.protectedReason(path), undefined);
  await assert.rejects(mac.register(user, change({ path: outside }), signal), { code: 'HTTP-403' });
});

test('folders can be renamed or deleted only when empty, unprotected, unregistered and outside registered directories', async t => {
  const { base, path, service, start, register } = await fixture(t);
  const rename = (at: string, name: string, hidden?: boolean) => service.renameFolder(user, { path: at, name, ...(hidden && { hidden }) }, signal);
  const remove = (at: string) => service.deleteFolder(user, { path: at }, signal);
  const refuse = async (call: Promise<unknown>, code: string, detail?: string) => assert.rejects(call, detail ? { code, detail } : { code });
  const alpha = join(base, 'alpha'), beta = join(base, 'beta'), empty = join(alpha, 'empty'), outer = join(base, 'outer'), child = join(outer, 'child');
  mkdirSync(empty, { recursive: true }); mkdirSync(child, { recursive: true });
  assert.deepEqual(await rename(alpha, 'renamed'), { path: join(base, 'renamed'), state: 'ok' });
  assert.deepEqual(await rename(join(base, 'renamed'), 'renamed'), { path: join(base, 'renamed'), state: 'ok' });
  assert.equal(existsSync(alpha), false); assert.ok(existsSync(join(base, 'renamed', 'empty')));
  assert.deepEqual(await remove(join(base, 'renamed', 'empty')), { deleted: true, path: join(base, 'renamed', 'empty') });
  writeFileSync(join(base, 'renamed', 'note.txt'), 'x');
  await refuse(remove(join(base, 'renamed')), 'HTTP-409', '目录不为空。');
  mkdirSync(beta); await refuse(rename(join(base, 'renamed'), 'beta'), 'HTTP-409', '已有同名文件夹。');
  await refuse(rename(join(base, 'renamed'), '.kept'), 'HTTP-400');
  assert.deepEqual(await rename(join(base, 'renamed'), '.kept', true), { path: join(base, '.kept'), state: 'ok' });
  for (const name of ['', '.', '..', 'a/b', 'a"b', 'a\\b', 'a\nb', 'x'.repeat(65)]) await refuse(rename(join(base, '.kept'), name), 'HTTP-400');
  await refuse(rename(join(base, 'missing'), 'x'), 'HTTP-404'); await refuse(remove(join(base, 'missing')), 'HTTP-404');
  const file = join(base, 'file'); writeFileSync(file, 'x');
  await refuse(rename(file, 'other'), 'HTTP-409', '路径不是目录。'); await refuse(remove(file), 'HTTP-409', '路径不是目录。');
  const link = join(base, 'link'); symlinkSync(join(base, '.kept'), link);
  await refuse(rename(link, 'other'), 'HTTP-409', '不能重命名符号链接。'); await refuse(remove(link), 'HTTP-409', '不能删除符号链接。');
  assert.equal((await service.browse(user, { path: base, hidden: true }, signal)).entries.find(entry => entry.name === 'link')?.link, true);
  for (const guarded of ['/', join(base, 'state')]) { await refuse(rename(guarded, 'x'), 'HTTP-403'); await refuse(remove(guarded), 'HTTP-403'); }
  await register();
  await refuse(rename(join(base, 'beta'), 'repo'), 'HTTP-409', '目标目录已经登记为工作空间。');
  await refuse(rename(path, 'other'), 'HTTP-409', '已登记的工作空间不能重命名。');
  await refuse(remove(path), 'HTTP-409', '已登记的工作空间不能删除。');
  const inside = join(path, 'www'); mkdirSync(inside, { recursive: true });
  await refuse(rename(inside, 'other'), 'HTTP-409', '不能在已登记的工作空间内重命名文件夹。');
  await refuse(remove(inside), 'HTTP-409', '不能在已登记的工作空间内删除文件夹。');
  await register(child);
  await refuse(rename(outer, 'other'), 'HTTP-409', '目录包含已登记的工作空间，不能重命名。');
  await refuse(remove(outer), 'HTTP-409', '目录包含已登记的工作空间，不能删除。');
  const mac = start({ platform: 'darwin', home: base }), outside = mkdtempSync(join(tmpdir(), 'outside-'));
  t.after(() => rmSync(outside, { recursive: true })); mkdirSync(join(outside, 'dir'));
  await assert.rejects(mac.renameFolder(user, { path: join(outside, 'dir'), name: 'x' }, signal), { code: 'HTTP-403', detail: 'Mac 上只能选家目录下的文件夹。' });
  await assert.rejects(mac.deleteFolder(user, { path: join(outside, 'dir') }, signal), { code: 'HTTP-403', detail: 'Mac 上只能选家目录下的文件夹。' });
});

test('unbindProject removes only the deleted project across workspaces, reloads that Cell and leaves local files untouched', async t => {
  const { base, path, second, file, service, register, bind, reloads } = await fixture(t);
  const third = join(base, 'third');
  mkdirSync(third);
  await register();
  await register(second);
  await register(third);
  await bind(path, ['lib', 'keep'], 'default');
  await bind(path, ['extra'], 'other');
  await bind(second, ['lib'], 'other');
  await bind(second, ['stay'], 'default');
  await file.update({ workspace: third }, { project: { lib: { hub: 'default' } } }, file.read({ workspace: third }));
  writeFileSync(join(path, 'keep.txt'), 'hello');
  writeFileSync(join(third, 'note.txt'), 'world');
  reloads.length = 0;

  const unbind = (service as unknown as { unbindProject(profile: string, project: string): Promise<void> }).unbindProject;
  await unbind('default', 'lib');

  assert.deepEqual(await service.scope.pairs(path), [
    { workspace: path, profile: 'default', project: 'keep' },
    { workspace: path, profile: 'other', project: 'extra' },
  ]);
  assert.deepEqual(await service.scope.pairs(second), [
    { workspace: second, profile: 'other', project: 'lib' },
    { workspace: second, profile: 'default', project: 'stay' },
  ]);
  assert.deepEqual(await service.scope.pairs(third), []);
  assert.deepEqual(reloads, ['default']);
  assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'hello');
  assert.equal(readFileSync(join(third, 'note.txt'), 'utf8'), 'world');
  assert.equal(existsSync(join(path, 'AGENTS.md')), true);

  await unbind('default', 'lib');
  assert.deepEqual(reloads, ['default']);
});
