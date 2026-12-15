import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { darwinMenuItems, hostBusy, powerGuard, resumeInterruptedOp, setHostPaused, startDarwinHost, type DarwinHostPaths, type DarwinMenuState } from './darwin-host.ts';
import { currentRelease, darwinOp, newestDevBuild, prepareDarwinRelease, preparedRelease, readDarwinOp, startDarwinOp, type DarwinArtifact } from './darwin-host-release.ts';
import { readLoginItem, writeLoginItem, type LoginItemApp } from './host-mode.ts';
import { pickOffer } from '../shared/native-remote.ts';

export type DarwinAppDeps = {
  paths: DarwinHostPaths;
  tray: { setMenu(items: MenuItemConstructorOptions[]): void; setToolTip(text: string): void };
  notify(message: string): void;
  confirm(message: string, confirm: string): Promise<boolean>;
  /** Undefined when the user cancels; `deleteData` only when they ticked it. */
  confirmUninstall(): Promise<{ deleteData: boolean } | undefined>;
  open(): void;
  quitApp(): void;
  login: LoginItemApp;
  blocker: { start(type: 'prevent-app-suspension'): number; stop(id: number): void };
  fetch(url: string): Promise<Response>;
  /** The signed channel's darwin/arm64 host, already verified by the caller. */
  channel(): Promise<DarwinArtifact | undefined>;
  /** Called after each change of the menu state (a phase change, an install step), so the launcher's row follows it. */
  changed?(): void;
  platform?: string;
  start?: typeof startDarwinHost;
  launch?: (argv: readonly string[]) => void;
  wait?: (ms: number) => Promise<void>;
};

const outcome = { uninstalled: '本机主机已卸载，工作空间保留。', committed: '本机主机已更新。', 'rolled-back': '本机主机更新失败，已回到原版本。', failed: '本机主机操作失败，主机已停住，需要处理。' };

/** Main process only: the Mac app's own local host, its menu bar item and its lifecycle. */
export function darwinLocalHost(deps: DarwinAppDeps) {
  const { paths } = deps;
  const wait = deps.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let supervisor: Awaited<ReturnType<typeof startDarwinHost>> | undefined;
  let stopPower = () => {};
  const state: DarwinMenuState = { phase: 'absent', paused: false, openAtLogin: false };
  let operating = false;

  function render() {
    state.openAtLogin = !!readLoginItem(deps.login, deps.platform)?.openAtLogin;
    if (operating || existsSync(paths.hostOp)) state.phase = 'operating';
    else if (!supervisor) state.phase = 'absent';
    else if (state.phase !== 'crashing') state.phase = 'running';
    deps.tray.setMenu(darwinMenuItems(state, actions));
    deps.tray.setToolTip(`Polyforge · ${state.phase}`);
    deps.changed?.();
  }

  async function supervise() {
    if (supervisor || !existsSync(paths.current)) return;
    supervisor = await (deps.start ?? startDarwinHost)(paths, () => {
      state.phase = 'crashing';
      deps.notify('本机主机 5 分钟内崩溃了 3 次，正在退避重启。');
      render();
    });
    stopPower = powerGuard(() => hostBusy(paths), deps.blocker);
  }

  async function refreshOffer() {
    const current = await currentRelease(paths);
    const offer = pickOffer(current, await deps.channel().catch(() => undefined), await newestDevBuild(paths), await preparedRelease(paths));
    state.offer = offer?.version;
    const previous = await readFile(join(paths.hostDir, 'previous.json'), 'utf8').then(JSON.parse, () => undefined);
    state.previous = previous?.current === current ? previous.version : undefined;
    return offer;
  }

  async function operate(kind: 'install' | 'upgrade' | 'rollback' | 'uninstall', version: string, deleteData = false) {
    operating = true;
    render();
    try {
      const op = await darwinOp(paths, kind, version);
      startDarwinOp(op, deps.launch);
      let resumes = 0;
      for (;;) {
        await wait(2_000);
        await supervise();
        const view = await readDarwinOp(paths, op.id);
        if (view.done === 'committed' && kind === 'uninstall') {
          await supervisor?.quit();
          supervisor = undefined;
          stopPower();
          // Last, as the plan orders it: the operation's own records live in the state directory.
          if (deleteData) await rm(paths.state, { recursive: true, force: true });
          writeLoginItem(deps.login, false, deps.platform);
          deps.notify(outcome.uninstalled);
          break;
        }
        if (view.done) {
          deps.notify(view.code ? `${outcome[view.done]}（${view.code}）` : outcome[view.done]);
          break;
        }
        state.step = view.step;
        if (resumeInterruptedOp(paths) && ++resumes > 3) {
          deps.notify('本机主机操作连续中断，已停止自动重跑。');
          break;
        }
        render();
      }
    } catch (error) {
      deps.notify(error instanceof Error ? error.message : '本机主机操作失败。');
    } finally {
      operating = false;
      state.step = undefined;
      await refreshOffer().catch(() => {});
      render();
    }
  }

  const actions = {
    open: () => deps.open(),
    pause(paused: boolean) {
      void setHostPaused(paths, paused).then(() => { state.paused = paused; render(); }, (error: Error) => deps.notify(error.message));
    },
    openAtLogin(on: boolean) { writeLoginItem(deps.login, on, deps.platform); render(); },
    install() {
      if (operating) return;
      void (async () => {
        const offer = await refreshOffer();
        if (!offer) return deps.notify('没有可安装的本机主机版本。');
        await prepareDarwinRelease(paths, offer, deps.fetch);
        await operate(await currentRelease(paths) ? 'upgrade' : 'install', offer.version);
      })().catch((error: Error) => { deps.notify(error.message); render(); });
    },
    rollback() { if (!operating && state.previous) void operate('rollback', state.previous); },
    uninstall() {
      if (operating) return;
      void (async () => {
        const answer = await deps.confirmUninstall();
        const version = await currentRelease(paths);
        if (answer && version) await operate('uninstall', version, answer.deleteData);
      })();
    },
    quit() {
      void (async () => {
        if (await hostBusy(paths).catch(() => false) && !await deps.confirm('本机主机有步骤在运行，退出会中断它们。仍要退出吗？', '退出')) return;
        deps.quitApp();
      })();
    },
  };

  return {
    async boot() {
      await supervise();
      await refreshOffer().catch(() => {});
      render();
    },
    get running() { return !!supervisor; },
    /** Stops both services; refuses (false) while a host operation runs. */
    async quit(): Promise<boolean> {
      if (!supervisor) return true;
      const stopped = await supervisor.quit();
      if (stopped) stopPower();
      return stopped;
    },
    /** Before the app replaces itself: no host operation may run, and the host stops taking work (or the user forces on). */
    async pauseForUpdate(): Promise<boolean> {
      if (existsSync(paths.hostOp)) {
        deps.notify('本机主机操作进行中，请等它完成后再更新应用。');
        return false;
      }
      if (!supervisor) return true;
      for (;;) {
        if (await setHostPaused(paths, true).catch(() => true)) return true;
        if (await deps.confirm('本机主机还有步骤在运行，更新应用会重启主机并打断它们。', '强制继续')) return true;
        if (!await deps.confirm('要等这些步骤做完再更新吗？选「取消」放弃这次更新。', '继续等')) {
          await setHostPaused(paths, false).catch(() => {});
          return false;
        }
        await wait(10_000);
      }
    },
    hostKey: () => readFile(join(paths.hostDir, 'host-key'), 'utf8').then(text => text.trim()),
    /** Starts the installed host's supervisor (the boot path): a no-op while it runs or nothing is installed. */
    supervise,
    actions,
  };
}
