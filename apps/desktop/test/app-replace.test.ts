// carries: apps/desktop/src/main/app-replace.ts
// Real files and processes; only hdiutil, ditto and open are stand-ins.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { discardApp, prepareApp, type AppUpdateView } from '../src/main/app-replace.ts';

const T = { timeout: 30_000 };
const dmg = Buffer.from('the disk image'), sha256 = createHash('sha256').update(dmg).digest('hex');

const { TMPDIR } = process.env, base = tmpdir();
afterEach(() => { if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR; });
/** An installed app in a folder of its own, and the image's volume with the new one beside its Applications link. */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(base, 'app-replace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'My Apps'), app = join(folder, 'Polyforge Dev.app'), log = join(root, 'log'), pid = join(root, 'pid'), temp = join(root, 'temp');
  const bundle = (path: string, version: string) => { mkdirSync(join(path, 'Contents'), { recursive: true }); writeFileSync(join(path, 'Contents/version'), version); };
  bundle(app, 'old');
  bundle(join(root, 'image/Polyforge Dev.app'), 'new');
  writeFileSync(join(root, 'image/Applications'), '');
  mkdirSync(temp);
  process.env.TMPDIR = temp;
  function tool(name: string, script: string) {
    writeFileSync(join(root, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(root, name), 0o755);
    return join(root, name);
  }
  // attach … -mountpoint VOLUME DMG; detach … VOLUME
  const tools = {
    hdiutil: tool('hdiutil', `if [ "$1" = attach ]; then shift $(($# - 2)); cp -R '${root}/image/.' "$1"; else shift $(($# - 1)); rm -rf "$1"/*; fi; echo "$0" >> '${log}'`),
    ditto: tool('ditto', 'cp -R "$1" "$2"'),
    open: tool('open', `if kill -0 "$(cat '${pid}')" 2> /dev/null; then echo "opened $1 too early"; else echo "opened $1"; fi >> '${log}'`),
  };
  const shown: AppUpdateView[] = [];
  const prepare = ({ digest = sha256, signal = new AbortController().signal, body = new Response(dmg, { headers: { 'content-length': String(dmg.length) } }) } = {}) =>
    prepareApp(app, { url: 'https://dl.example.test/app.dmg', sha256: digest }, { request: async () => body, signal, show: view => shown.push(view), tools });
  return {
    app, folder, temp, tool, prepare, shown,
    version: (path = app) => readFileSync(join(path, 'Contents/version'), 'utf8'),
    log: () => existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [],
    /** The app's own process: it replaces the app on its way out, says how that went, and ends a moment later. */
    async quit() {
      const child = spawn(process.execPath, [...process.execArgv.filter(arg => !arg.startsWith('--test')), '--input-type=module', '-e', `
        import { writeFileSync } from 'node:fs';
        import { replaceApp } from ${JSON.stringify(new URL('../src/main/app-replace.ts', import.meta.url).href)};
        writeFileSync(${JSON.stringify(pid)}, String(process.pid));
        console.log(replaceApp(${JSON.stringify(app)}, ${JSON.stringify(tools)}) ?? 'replaced');
        setTimeout(() => {}, 500);`], { stdio: ['ignore', 'pipe', 'inherit'] });
      let said = '';
      child.stdout.setEncoding('utf8').on('data', text => { said += text; });
      await once(child, 'close');
      return said.trimEnd();
    },
  };
}

test('the app is replaced as it quits and opened once it has ended', T, async t => {
  const f = fixture(t);
  // What an update cut short left.
  for (const left of ['.new', '.old']) mkdirSync(join(`${f.app}${left}`, 'Contents'), { recursive: true });
  await f.prepare();
  assert.deepEqual(f.shown, [{ received: 0, total: dmg.length }, 'preparing']);
  assert.deepEqual([f.version(), f.version(`${f.app}.new`)], ['old', 'new']);
  assert.deepEqual(readdirSync(f.temp), []);
  assert.equal(await f.quit(), 'replaced');
  assert.equal(f.version(), 'new');
  assert.deepEqual(readdirSync(f.folder), ['Polyforge Dev.app']);
  const opened = () => f.log().filter(line => line.startsWith('opened'));
  await t.waitFor(() => assert.deepEqual(opened(), [`opened ${f.app}`]), { timeout: 20_000 });
});

test('a failure before the quit leaves the app alone', T, async t => {
  const alone = (f: ReturnType<typeof fixture>) => {
    assert.equal(f.version(), 'old');
    assert.deepEqual([readdirSync(f.folder), readdirSync(f.temp)], [['Polyforge Dev.app'], []]);
  };
  const digest = fixture(t);
  await assert.rejects(digest.prepare({ digest: 'a'.repeat(64) }), { message: '应用安装包校验失败，已拒绝更新。' });
  alone(digest);
  const mount = fixture(t);
  mount.tool('hdiutil', 'echo "no mountable file systems" >&2; exit 1');
  await assert.rejects(mount.prepare(), { message: '应用安装包打不开：no mountable file systems' });
  alone(mount);
  const folder = fixture(t);
  folder.tool('ditto', 'mkdir "$2"; echo "Permission denied" >&2; exit 1');
  await assert.rejects(folder.prepare(), { message: `无法把新版本放到 ${folder.folder}：Permission denied` });
  alone(folder);
  assert.equal(folder.log().length, 2, 'the image is detached all the same');

  const download = fixture(t), stop = new AbortController();
  const half = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(dmg.subarray(0, 4));
    stop.signal.addEventListener('abort', () => controller.error(stop.signal.reason));
    setTimeout(() => stop.abort(), 50);
  } }));
  await assert.rejects(download.prepare({ signal: stop.signal, body: half }), { name: 'AbortError' });
  alone(download);
  const copy = fixture(t), cancel = new AbortController();
  copy.tool('ditto', 'mkdir "$2"; exec sleep 20');
  const copying = assert.rejects(copy.prepare({ signal: cancel.signal }), { name: 'AbortError' });
  await t.waitFor(() => assert.ok(existsSync(`${copy.app}.new`)), { timeout: 20_000 });
  cancel.abort();
  await copying;
  alone(copy);

  // Prepared, then the user would not have the host's steps cut off.
  const dropped = fixture(t);
  await dropped.prepare();
  await discardApp(dropped.app);
  alone(dropped);
});

test('a rename that fails puts the old app back and opens it', T, async t => {
  const f = fixture(t);
  assert.match(await f.quit(), /^ENOENT: .*rename/);
  assert.equal(f.version(), 'old');
  assert.deepEqual(readdirSync(f.folder), ['Polyforge Dev.app']);
  await t.waitFor(() => assert.deepEqual(f.log(), [`opened ${f.app}`]), { timeout: 20_000 });
});
