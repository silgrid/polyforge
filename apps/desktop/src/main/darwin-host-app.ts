import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import {
  applyTailscaleServe, isHostOpOwnerAlive, parseHostOpState, parseTailscaleStatus, prepareHostRelease, tailscaleDnsName, tailscaleHealth,
  tailscaleLogin, TailscaleOpError, type HostOpState, type HostRelease, type TailscaleCli,
} from '@polyforge/host';
import type { MobileAccessBridge, MobileAccessResult, MobileAccessState } from '@polyforge/ui/kit/browser';
import { CLIENT_MOBILE_ACCESS } from '../shared/client-app-bridge.ts';
import { isDevVersion } from '@polyforge/contract';
import {
  darwinMenuItems, darwinTailscaleCli, darwinHostLogDir, hostBusy, hostLogTail, hostOpActive, hostOpFailCode, hostPort,
  hostTailscaleEnabled, macHostName, powerGuard, resumeInterruptedOp, setHostPaused, setHostTailscaleEnabled, spawnDetached,
  stationLogExcerpt, startDarwinHost, stuckHostOp, type DarwinHostPaths, type DarwinMenuState,
} from './darwin-host.ts';
import {
  currentRelease, darwinOp, darwinReaddress, localHostOffer, readDarwinOp, startDarwinOp, type OpChild, type OpLaunch,
} from './darwin-host-release.ts';
import type { AppUpdateView } from './app-replace.ts';
import { readLoginItem, writeLoginItem, type LoginItemApp } from './host-mode.ts';
import { detectOtherPf } from './other-pf.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { LocalOpView } from '../launcher/bridge.ts';

export type DarwinAppDeps = {
  paths: DarwinHostPaths;
  appName?: string;
  tray: { setMenu(items: MenuItemConstructorOptions[]): void; setToolTip(text: string): void };
  notify(message: string): void;
  confirm(message: string, confirm: string): Promise<boolean>;
    /** Undefined when the user cancels. */
  confirmUninstall(): Promise<{ deleteData: boolean } | undefined>;
  open(): void;
  quitApp(): void;
    /** 「取消更新」 while the app's own update is on its way. */
  cancelAppUpdate?(): void;
  login: LoginItemApp;
  blocker: { start(type: 'prevent-app-suspension'): number; stop(id: number): void };
  fetch: typeof fetch;
    /** The channel's darwin/arm64 host, its signature already verified by the caller. */
  channel(): Promise<HostRelease | undefined>;
    /** After each change of the menu state, so the launcher's row follows it. */
  changed?(): void;
    /** The Tailscale login link, in the system browser. */
  openExternal(url: string): void;
  tailscaleCli?: TailscaleCli;
  ipc?: { handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void };
  platform?: string;
  clientVersion?: string;
  start?: typeof startDarwinHost;
  launch?: OpLaunch;
  wait?: (ms: number) => Promise<void>;
};

const outcome = { uninstalled: '本机主机已卸载，工作空间保留。', committed: '本机主机已更新。', 'rolled-back': '本机主机更新失败，已回到原版本。', failed: '本机主机操作失败，主机已停住，需要处理。' };

export function darwinLocalHost(deps: DarwinAppDeps) {
  const { paths } = deps;
  const wait = deps.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let supervisor: Awaited<ReturnType<typeof startDarwinHost>> | undefined;
  let stopPower = () => {};
  const state: DarwinMenuState = { phase: 'absent', paused: false, openAtLogin: false };
  let operating = false;
    // The offer and the package download run before the operation's own steps; the row must not start a second one meanwhile.
  let preparing = false;
    // The last operation followed: its record may outlive its end, or its last allowed resume.
  let followed: string | undefined;
  let opView: LocalOpView | undefined;

    // Tailscale login and Serve run here in the app; the address rewrite is a hostop readdress, which restarts the station
    // through the hold file while the supervisor keeps the services.
  const cli = deps.tailscaleCli ?? darwinTailscaleCli(paths);
  let loginRun: Promise<MobileAccessResult> | undefined;
  let loginUrl: string | undefined;
  let publishing = false;

  async function mobileState(): Promise<MobileAccessState> {
    const enabled = hostTailscaleEnabled(paths);
    if (!enabled) return { enabled: false, phase: 'off', hostName: macHostName() };
    if (loginRun) return { enabled: true, phase: 'wait-login', hostName: macHostName(), ...(loginUrl && { loginUrl }) };
    if (publishing) return { enabled: true, phase: 'publish', hostName: macHostName() };
    const [phase, dnsName] = await Promise.all([
      tailscaleHealth(cli, { port: hostPort(paths) }).catch(() => 'unavailable' as const),
      tailscaleDnsName(cli).catch(() => undefined),
    ]);
    return { enabled: true, phase, hostName: macHostName(), ...(dnsName && { dnsName }) };
  }

    /** Serve's mapping, then the readdress that puts the ts.net name into the station's origins. */
  async function publish(): Promise<MobileAccessResult> {
    const dns = await tailscaleDnsName(cli);
    if (!dns) {
      const status = await cli(['status', '--json']);
      const info = !status.code ? parseTailscaleStatus(status.stdout) : undefined;
      return info?.backendState === 'Running' ?
        { ok: false, code: 'https-unavailable', message: 'tailnet 未启用 HTTPS 证书，手机无法经 ts.net 访问；请在 Tailscale 管理后台的 DNS 页开启后重试。' } :
        { ok: false, code: 'not-ready', message: 'Tailscale 节点尚未就绪，请稍后再试。' };
    }
    try { await applyTailscaleServe(cli, { port: hostPort(paths), dns }); }
    catch (error) {
      if (!(error instanceof TailscaleOpError)) throw error;
      const messages = { 'serve-status-failed': '无法读取 Tailscale Serve 的配置。',
        'port-conflict': 'Serve 的 443 或 8443 已被别的映射占用，请检查 Tailscale 的 Serve 设置。',
        'serve-failed': '配置 Tailscale Serve 失败，请重试。' } as Record<string, string>;
      return { ok: false, code: error.code, message: messages[error.code] ?? '配置对外访问失败，请重试。' };
    }
    const op = await darwinReaddress(paths, dns);
    startDarwinOp(paths, op, deps.launch);
    for (let polls = 0; polls < 90; polls++) {
      await wait(2_000);
      const view = await readDarwinOp(paths, op.id);
      if (view.done === 'committed') return { ok: true };
      if (view.done === 'failed') return { ok: false, code: 'op-failed', message: `改写主机地址失败（${view.code ?? '未知原因'}），请重试。` };
    }
    return { ok: false, code: 'op-failed', message: '改写主机地址超时，请重试。' };
  }

  const mobile: MobileAccessBridge = {
    state: mobileState,
    setEnabled(enabled) {
      try {
        if (!existsSync(join(paths.hostDir, 'host.json'))) throw new Error('not-installed');
        setHostTailscaleEnabled(paths, enabled);
        return Promise.resolve({ ok: true });
      } catch {
        return Promise.resolve({ ok: false, code: 'not-ready', message: '本机主机尚未安装，无法更改开关。' });
      }
    },
    login(nodeName) {
      if (loginRun || publishing) return Promise.resolve({ ok: false, code: 'busy', message: '上一次登录或发布还没有结束，请稍候。' });
      const run = (async (): Promise<MobileAccessResult> => {
        loginUrl = undefined;
        try {
          await tailscaleLogin(cli, {
            hostname: nodeName || undefined,
            note: detail => {
              const url = /^auth-url=(.+)$/.exec(detail)?.[1];
              if (url) { loginUrl = url; deps.openExternal(url); }
            },
            now: Date.now, sleep: ms => wait(ms),
          });
        } catch (error) {
          const timeout = error instanceof TailscaleOpError && error.code === 'login-timeout';
          return { ok: false, code: timeout ? 'login-timeout' : 'login-failed',
            message: timeout ? '等待登录超时：请在浏览器完成登录后再试一次。' : '登录 Tailscale 失败，请重试。' };
        } finally { loginUrl = undefined; }
        publishing = true;
        try { return await publish(); }
        catch (error) { return { ok: false, code: 'op-failed', message: error instanceof Error ? error.message : '发布对外访问失败。' }; }
        finally { publishing = false; }
      })();
      loginRun = run;
      return run.finally(() => { loginRun = undefined; });
    },
  };

  function render() {
    state.openAtLogin = !!readLoginItem(deps.login, deps.platform)?.openAtLogin;
    if (operating) state.phase = 'operating';
    else if (unfinished()) state.phase = 'unfinished';
    else if (existsSync(paths.hostOp)) state.phase = 'operating';
    else if (!supervisor) state.phase = 'absent';
    else if (state.phase !== 'crashing') state.phase = 'running';
    state.downloading = preparing && opView && !opView.done ? opView.download ?? {} : undefined;
    const appName = deps.appName ?? 'Polyforge';
    deps.tray.setMenu(darwinMenuItems(state, actions, appName));
    deps.tray.setToolTip(`${appName} · ${state.phase}`);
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
    const channel = await deps.channel().catch(() => undefined);
    const offer = localHostOffer(current, deps.clientVersion ?? '', channel);
    state.offer = offer?.version;
    state.reinstall = isDevVersion(deps.clientVersion ?? '') && current !== '' && !isDevVersion(current);
    const previous = await readFile(join(paths.hostDir, 'previous.json'), 'utf8').then(JSON.parse, () => undefined);
    state.previous = previous?.current === current ? previous.version : undefined;
    return offer;
  }

  let shownAt = 0;
    /** The menu is redrawn at most once a second. */
  function downloaded(received: number, total = opView?.download?.total) {
    opView = { ...opView!, download: { received, ...(total !== undefined && { total }) } };
    if (!received || Date.now() - shownAt < 1_000) return;
    shownAt = Date.now();
    render();
  }

  const localKinds = new Set<LocalOpView['kind']>(['install', 'upgrade', 'rollback', 'uninstall']);

    /** An operation that stopped halfway, which only installing again goes on from. A stopped readdress is none: the host runs without it. */
  function unfinished(): HostOpState | undefined {
    const record = stuckHostOp(paths);
    return record && localKinds.has(record.kind as LocalOpView['kind']) ? record : undefined;
  }

    /** Whether a newer version is an update: not over a first install, a reinstall or an unfinished one. */
  const updatable = () => existsSync(paths.current) && !state.reinstall && !unfinished();

    /** An operation that left the install unfinished shows as that, with its own reason and log. */
  function currentView(): LocalOpView | undefined {
    const left = !opView || opView.done === 'failed' ? unfinished() : undefined;
    if (!left) return opView;
    const { id, step, from } = left;
        // A retry that failed before it left a record of its own is what to tell of, not the older failure.
    const { kind, startedAt, version: to = left.to, code = hostOpFailCode(paths, id) } =
      opView ?? { kind: left.kind as LocalOpView['kind'], startedAt: left.startedAt };
    return { kind, startedAt, ...(opView?.log && { log: opView.log }),
      interrupted: { id, kind, step, startedAt, ...(from !== undefined && { from }), ...(to !== undefined && { to }), resumable: false, ...(code && { code }) } };
  }

  function localRecord(): HostOpState | undefined {
    if (!existsSync(paths.hostOp)) return undefined;
    try {
      const state = parseHostOpState(readFileSync(paths.hostOp, 'utf8'));
      if (state.phase === 'stuck' || !localKinds.has(state.kind as LocalOpView['kind'])) return undefined;
      return state;
    } catch { return undefined; }
  }

  function resumableRecord(): HostOpState | undefined {
    const state = localRecord();
    return state && !isHostOpOwnerAlive(state) ? state : undefined;
  }

    /** Shared by a fresh operate() and a resume. */
  async function follow(id: string, kind: LocalOpView['kind'], child: OpChild | void) {
    let exited = false;
        // A failed spawn emits 'error' and never 'exit': both count, or the view would wait forever.
    child?.once('exit', () => { exited = true; });
    child?.once('error', () => { exited = true; });
        // hostop records its claim before any work: an exit with neither a record nor an event of this operation means it
        // never came up, whenever that happens.
    let resumes = 0;
    for (;;) {
      await wait(2_000);
      await supervise();
            // Read before the record: a hostop that ends while it is read has left its result by the next poll.
      const gone = exited;
            // An uninstall that deletes the data takes its own records along: no state directory is its committed end.
      const view = kind === 'uninstall' && !existsSync(paths.state) ? { done: 'committed' as const } : await readDarwinOp(paths, id);
      if (gone && !view.done && view.step === undefined) {
        const tail = hostLogTail(join(darwinHostLogDir(paths), 'hostop.log'), 5);
        opView = { ...opView!, done: 'failed', code: 'hostop-exited-early', ...(tail && { log: tail }) };
        deps.notify(`${outcome.failed}（hostop-exited-early）`);
        break;
      }
      if (view.done) {
                // A readiness failure's reason is in the station log, whether it ended failed or rolled back.
        const log = view.code === 'hostop-readiness-timeout' ? stationLogExcerpt(paths) : '';
        opView = { ...opView!, done: view.done, ...(view.code && { code: view.code }), ...(log && { log }) };
      }
      else opView = { ...opView!, ...(view.step && { step: view.step }) };
      if (view.done === 'committed' && kind === 'uninstall') {
        await supervisor?.quit();
        supervisor = undefined;
        stopPower();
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
        opView = { ...opView!, done: 'failed', code: 'resumes-exhausted' };
        deps.notify('本机主机操作连续中断，已停止自动重跑。');
        break;
      }
      render();
    }
  }

  async function runOperation(kind: LocalOpView['kind'], startedAt: string, version: string | undefined,
    start: () => Promise<{ id: string; child: OpChild | void }>) {
    operating = true;
        // A throw before the operation starts must end in a failed view of this one, not in the previous operation's.
    opView = { kind, startedAt, ...(version !== undefined && { version }) };
    render();
    try {
      const { id, child } = await start();
      followed = id;
      await follow(id, kind, child);
    } catch (error) {
      const message = error instanceof Error ? error.message : '本机主机操作失败。';
            // The row's button comes back and offers 重试 instead of staying disabled.
      opView = { ...opView!, done: 'failed', code: message };
      deps.notify(message);
    } finally {
      operating = false;
      state.step = undefined;
      await refreshOffer().catch(() => {});
      if (!(kind === 'uninstall' && opView?.done === 'committed')) await supervise().catch(() => {});
      render();
    }
  }

  function operate(kind: 'install' | 'upgrade' | 'rollback' | 'uninstall', version: string, deleteData = false) {
    return runOperation(kind, new Date().toISOString(), version, async () => {
      const op = await darwinOp(paths, kind, version, undefined, deleteData);
      const child = startDarwinOp(paths, op, deps.launch);
      return { id: op.id, child };
    });
  }

    /** Follows an operation this app did not start: the page's update, or one left from before the app started. */
  function adopt() {
        // No await may separate this from runOperation, which sets operating: a click may already be following or preparing one.
    if (operating || preparing) return;
    const record = localRecord();
    if (!record || record.id === followed) return;
    const kind = record.kind as LocalOpView['kind'];
    void runOperation(kind, record.startedAt, record.to ?? record.from, async () => ({ id: record.id, child: undefined }));
  }

  const actions = {
    cancelAppUpdate: () => deps.cancelAppUpdate?.(),
    open: () => deps.open(),
    pause(paused: boolean) {
      void setHostPaused(paths, paused).then(() => { state.paused = paused; render(); }, (error: Error) => deps.notify(error.message));
    },
    openAtLogin(on: boolean) { writeLoginItem(deps.login, on, deps.platform); render(); },
    install() {
      if (operating || preparing) return;
      void detectOtherPf(paths.home).then(running => { if (running) deps.notify(WORKSTATION_COPY.check.otherPf); });
            // Shown from here on: the row's button cannot start a second one, and every failure ends in the row's view.
      preparing = true;
      opView = { kind: 'install', startedAt: new Date().toISOString() };
      render();
      void (async () => {
        try {
          const offer = await refreshOffer();
          const current = await currentRelease(paths);
                    // A stuck record gives way to an install only; with nothing newer in the channel that is the installed version again.
          const stuck = stuckHostOp(paths) !== undefined;
          const version = offer?.version ?? (stuck ? current : '');
          if (!version) {
                        // In the row, not a system notification: that would repeat on every refresh.
            const reason = '没有可安装的本机主机版本。';
            opView = { ...opView!, done: 'failed', code: reason };
            render();
            return;
          }
          opView = { ...opView!, version };
          render();
          if (offer) await prepareHostRelease(paths.releases, offer,
            { signal: new AbortController().signal, request: deps.fetch, progress: downloaded });
          await operate(current && !stuck ? 'upgrade' : 'install', version);
        } catch (error) {
          const message = error instanceof Error ? error.message : '本机主机操作失败。';
          opView = { ...opView!, done: 'failed', code: message };
          deps.notify(message);
          render();
        } finally {
          preparing = false;
        }
      })();
    },
    rollback() { if (!operating && !preparing && state.previous) void operate('rollback', state.previous); },
        /** Takes over a dead owner's operation from its recorded command; false when there is nothing resumable. */
    resume(): boolean {
      if (operating || preparing) return false;
      const record = resumableRecord();
      if (!record) return false;
      const kind = record.kind as LocalOpView['kind'];
      const version = record.to ?? record.from;
      const launch = deps.launch ?? ((argv: readonly string[], logFile: string) => spawnDetached(argv, logFile));
      void runOperation(kind, record.startedAt, version, () => {
        const child = launch([...record.cmd, '--resume'], join(darwinHostLogDir(paths), 'hostop.log'));
        return Promise.resolve({ id: record.id, child });
      });
      return true;
    },
    uninstall() {
      if (operating || preparing) return;
      void (async () => {
        const answer = await deps.confirmUninstall();
        const version = await currentRelease(paths);
        if (!answer || !version) return;
                // An update may have begun while the question was open.
        if (operating || preparing) return deps.notify('本机主机操作进行中，请等它完成后再卸载。');
        await operate('uninstall', version, answer.deleteData);
      })();
    },
    quit() {
      void (async () => {
        if (await hostBusy(paths).catch(() => false) && !await deps.confirm('本机主机有步骤在运行，退出会中断它们。仍要退出吗？', '退出')) return;
        deps.quitApp();
      })();
    },
  };

  const ipc = deps.ipc;
  if (ipc) {
    ipc.handle(CLIENT_MOBILE_ACCESS.state, () => mobileState());
    ipc.handle(CLIENT_MOBILE_ACCESS.setEnabled, (_event, enabled: unknown) => mobile.setEnabled(enabled === true));
    ipc.handle(CLIENT_MOBILE_ACCESS.login, (_event, nodeName: unknown) => mobile.login(typeof nodeName === 'string' ? nodeName : ''));
  }

  return {
    async boot() {
      await supervise();
            // Before the channel is read: an operation just resumed may end, its record gone, while the network is slow.
      if (supervisor) adopt();
      await refreshOffer().catch(() => {});
      render();
      adopt();
      setInterval(adopt, 2_000).unref();
    },
    get running() { return !!supervisor; },
        /** The host's page and row then offer 重新安装 instead of 打开. */
    get unfinished() { return unfinished() !== undefined; },
        /** Refuses (false) while a host operation runs. */
    async quit(): Promise<boolean> {
      if (!supervisor) return true;
      const stopped = await supervisor.quit();
      if (stopped) stopPower();
      return stopped;
    },
    showAppUpdate(view: AppUpdateView | undefined) { state.appUpdate = view; render(); },
        /** Before the app replaces itself: no host operation may run, and the host stops taking work (or the user forces on). */
    async pauseForUpdate(): Promise<boolean> {
      if (hostOpActive(paths)) {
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
        /** Undefined when none is under way, just finished or left unfinished. */
    op: currentView,
        /** Main sends the view's end once and then consumes it, so a reopened page does not repeat it. */
    clearOp() { opView = undefined; },
    supervise,
    mobile,
    actions,
        /**
         * The newer host package, read afresh, for 「检查更新…」. Transition: this and the menu's 「更新本机主机到」 go once no
         * Mac host remains, a rollback's target included, whose page still asks the app instead of updating itself.
         */
    async updateOffer() {
      const offer = await refreshOffer();
      render();
      return offer && updatable() ? offer : undefined;
    },
  };
}
