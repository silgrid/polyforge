// The Mac app's update of itself (app-update.ts): the new app is made ready beside the running one, which changes nothing
// for it, and takes its place as the app quits. The app renames and deletes itself in its own process: macOS lets an app
// change its own bundle, not another program's.
import { download, megabytes } from '@polyforge/host';
import { messageOf, runFile, StepFailure } from '@polyforge/kernel';
import { spawn } from 'node:child_process';
import { renameSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** What the update shows while the app works on: its download, then the unpacking. */
export type AppUpdateView = { received: number; total?: number } | 'preparing';
/** The app's DMG as the channel's signed manifest names it. */
export type AppDownload = { url: string; sha256: string };

const system = { hdiutil: '/usr/bin/hdiutil', ditto: '/usr/bin/ditto', open: '/usr/bin/open' };
/** In the app's own folder: on the same volume, and written before anything stops for the update. */
const beside = (app: string) => ({ fresh: `${app}.new`, old: `${app}.old` });
// rm of fs/promises takes an app's app.asar for a folder in Electron and fails; rmSync does not.
const remove = async (path: string) => rmSync(path, { recursive: true, force: true });

/** Downloads the DMG and copies its app to `<app>.new`; a failure or an abort leaves neither. */
export async function prepareApp(app: string, { url, sha256 }: AppDownload, { request, signal, show, tools = system }:
  { request: typeof fetch; signal: AbortSignal; show(view: AppUpdateView): void; tools?: typeof system }): Promise<void> {
  const { fresh, old } = beside(app);
  const work = await mkdtemp(join(tmpdir(), 'polyforge-app-')), dmg = join(work, 'app.dmg'), volume = join(work, 'volume');
  async function run(what: string, file: string, args: string[]) {
    const ran = await runFile(file, args, { timeoutMs: 300_000, signal, env: process.env });
    signal.throwIfAborted();
    if (ran.code !== 0) throw new StepFailure('package-invalid', `${what}：${ran.stderr.trim() || ran.error}`);
  }
  let size: number | undefined, shownAt = 0;
  try {
    const { digests } = await download(request, url, dmg, { origin: { host: new URL(url).host, name: '更新频道', size: megabytes, stallHint: true },
      name: '应用安装包', limit: 1024 ** 3, downloadMs: 30 * 60_000, stallMs: 120_000, signal, hashes: ['sha256'],
      progress(received, total = size) {
        size = total;
        if (Date.now() - shownAt < 1_000) return;
        shownAt = Date.now();
        show({ received, total });
      } });
    if (digests.sha256!.toString('hex') !== sha256) throw new StepFailure('package-invalid', '应用安装包校验失败，已拒绝更新。');
    show('preparing');
    await Promise.all([remove(fresh), remove(old), mkdir(volume)]);
    try {
      await run('应用安装包打不开', tools.hdiutil, ['attach', '-quiet', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', volume, dmg]);
      const name = (await readdir(volume)).find(entry => entry.endsWith('.app'))!;
      await run(`无法把新版本放到 ${dirname(app)}`, tools.ditto, [join(volume, name), fresh]);
    } finally { await runFile(tools.hdiutil, ['detach', '-quiet', '-force', volume], { timeoutMs: 60_000, env: process.env }); }
  } catch (error) {
    await remove(fresh);
    throw error;
  } finally { await remove(work); }
}

export const discardApp = (app: string) => remove(beside(app).fresh);

/**
 * Puts `<app>.new` in the app's place, or leaves the app as it was, and opens the app there once this process has ended.
 * For the app's way out: with it running, a page process started later would mix both versions' files. Returns why it failed.
 */
export function replaceApp(app: string, tools = system): string | undefined {
  const { fresh, old } = beside(app);
  let failure: string | undefined;
  try {
    renameSync(app, old);
    try { renameSync(fresh, app); }
    catch (error) { renameSync(old, app); throw error; }
  } catch (error) { failure = messageOf(error); }
  spawn('/bin/sh', ['-c', 'while kill -0 "$1" 2> /dev/null; do sleep 0.2; done; exec "$2" "$3"', 'reopen', String(process.pid), tools.open, app],
    { detached: true, stdio: 'ignore' }).unref();
  rmSync(failure === undefined ? old : fresh, { recursive: true, force: true });
  return failure;
}
