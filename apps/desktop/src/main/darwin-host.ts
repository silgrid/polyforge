import { execFile, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { readMode, writeFileAtomic } from '@polyforge/kernel';
import {
  isHostOpOwnerAlive, parseHostOpEvents, parseHostOpState, SERVICE_START_MARKER_RE, tailscaleCliPath, tailscaleSocket, tailscaledArgs,
  type HostOpState, type TailscaleCli,
} from '@polyforge/host';
import type { AppUpdateView } from './app-replace.ts';
import { openHostLog, superviseDarwinHost } from './darwin-supervisor.ts';

export const MAC_HOST_PORT = 30143;
const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function darwinHostPaths(home: string) {
  const install = join(home, '.local/lib/polyforge'), state = join(home, '.local/state/polyforge/station');
  const hostDir = join(state, 'host');
  return { home, install, state, hostDir, current: join(install, 'current'), releases: join(install, 'releases'),
    hold: join(hostDir, 'hold'), hostOp: join(hostDir, 'host-op.json') };
}
export type DarwinHostPaths = ReturnType<typeof darwinHostPaths>;

type Run = (file: string, args: string[]) => Promise<{ code: number; stdout: string }>;
export const runFile: Run = (file, args) => new Promise(resolve => {
  execFile(file, args, { encoding: 'utf8', timeout: 10_000, env: { PATH: systemPath, LC_ALL: 'C' } }, (error, stdout) =>
    resolve({ code: error ? typeof error.code === 'number' ? error.code : -1 : 0, stdout }));
});
export const darwinHostLogDir = (paths: DarwinHostPaths) => join(paths.hostDir, 'logs');

export const spawnDetached = (argv: readonly string[], logFile?: string) => {
  // hostop's output is the only place its startup failures show up; an unreadable log never stops the launch itself.
  let log: number | undefined;
  try { log = logFile === undefined ? undefined : openHostLog(logFile); }
  catch { /* the launch is best-effort on its log */ }
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { detached: true, stdio: log === undefined ? 'ignore' : ['ignore', log, log], env: { HOME: homedir(), PATH: systemPath } });
  } finally {
    if (log !== undefined) closeSync(log);
  }
  // A missing release (an uninstall that already removed it) is reported by the operation log, not by a crash here.
  // A failed spawn (a missing or non-executable file) never emits an exit: its error in the log is the only trace.
  child.on('error', error => {
    if (logFile === undefined) return;
    try { appendFileSync(logFile, `${error instanceof Error ? error.message : String(error)}\n`); } catch { /* best-effort */ }
  });
  child.unref();
  return child;
};

/** A previous app run's children: listeners on the built-in AIHub's and the host's page ports whose executable lies
 * under the install directory, and a tailscaled still holding the node's state directory (the app was killed -9: two
 * nodes cannot share one state directory). */
export async function clearStaleChildren(paths: DarwinHostPaths, port: number, run: Run = runFile,
  kill: (pid: number) => void = pid => process.kill(pid, 'SIGTERM')) {
  for (const p of [hostAihubPort(paths), port]) {
    const listeners = await run('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${p}`, '-sTCP:LISTEN']);
    for (const pid of listeners.stdout.split('\n').filter(line => /^\d+$/.test(line))) {
      const exe = (await run('/bin/ps', ['-o', 'comm=', '-p', pid])).stdout.trim();
      if (exe.startsWith(`${paths.install}/`)) kill(Number(pid));
    }
  }
  // pgrep matches the full command line; the pattern is the state directory's path, so only the node's own
  // --statedir/--socket arguments can name it.
  const pattern = join(paths.state, 'tailscale').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stale = await run('/usr/bin/pgrep', ['-f', pattern]);
  for (const pid of stale.stdout.split('\n').filter(line => /^\d+$/.test(line))) kill(Number(pid));
}

/** An interrupted host operation (its record says running, its process is gone) runs again from its recorded command. */
export function resumeInterruptedOp(paths: DarwinHostPaths, launch: (argv: readonly string[], logFile: string) => void =
  (argv, logFile) => spawnDetached(argv, logFile), alive = isHostOpOwnerAlive): boolean {
  if (!existsSync(paths.hostOp)) return false;
  const state = parseHostOpState(readFileSync(paths.hostOp, 'utf8'));
  if (state.phase === 'stuck' || alive(state)) return false;
  launch([...state.cmd, '--resume'], join(darwinHostLogDir(paths), 'hostop.log'));
  return true;
}

/** The record a failed host operation left stuck, its process gone: hostop lets only a new install take it over. */
export function stuckHostOp(paths: DarwinHostPaths): HostOpState | undefined {
  if (!existsSync(paths.hostOp)) return undefined;
  try {
    const state = parseHostOpState(readFileSync(paths.hostOp, 'utf8'));
    return state.phase === 'stuck' && !isHostOpOwnerAlive(state) ? state : undefined;
  } catch { return undefined; }
}

/** Whether a host operation runs or is still to go on by itself: the app then neither quits nor replaces itself. */
export const hostOpActive = (paths: DarwinHostPaths) => existsSync(paths.hostOp) && !stuckHostOp(paths);

/** The last failure code in operation `id`'s log. */
export function hostOpFailCode(paths: DarwinHostPaths, id: string): string | undefined {
  try { return parseHostOpEvents(readFileSync(join(paths.hostDir, 'ops', `${id}.jsonl`), 'utf8')).findLast(event => event.code)?.code; }
  catch { return undefined; }
}

/** Moves a dead owner's host-op.json aside as host-op.stale-<id>.json; no record is fine, an unreadable one throws. */
export function cleanupInterruptedOp(paths: DarwinHostPaths): void {
  if (!existsSync(paths.hostOp)) return;
  const state = parseHostOpState(readFileSync(paths.hostOp, 'utf8'));
  renameSync(paths.hostOp, join(paths.hostDir, `host-op.stale-${state.id}.json`));
}

export function hostPort(paths: DarwinHostPaths): number {
  try {
    const port = JSON.parse(readFileSync(join(paths.hostDir, 'host.json'), 'utf8')).port;
    if (Number.isInteger(port)) return port;
  } catch { /* not installed yet */ }
  return MAC_HOST_PORT;
}

/** The built-in AIHub's port as hostop recorded it (host.json `aihubPort`); 8420 until an installation chose another. */
export function hostAihubPort(paths: DarwinHostPaths): number {
  try {
    const port = JSON.parse(readFileSync(join(paths.hostDir, 'host.json'), 'utf8')).aihubPort;
    if (Number.isInteger(port)) return port;
  } catch { /* not installed yet */ }
  return 8420;
}

/** The host's own engine answers on the state directory's socket with the state directory's config (hostop's own
 * pf calls take the same flags), so the menu's questions never reach an account's own pf. */
const hostPfFlags = (paths: DarwinHostPaths) =>
  ['--config', join(paths.state, 'config', 'config.toml'), '--socket', join(paths.state, 'engine', 'daemon.sock')];

/** What `pf --json ops status` says is running: a work item's step or a task round keeps the Mac awake. */
export async function hostBusy(paths: DarwinHostPaths, run: Run = runFile): Promise<boolean> {
  const r = await run(join(paths.current, 'bin/pf'), [...hostPfFlags(paths), '--json', 'ops', 'status']);
  try {
    const status = JSON.parse(r.stdout);
    return r.code === 0 && ((status.queue?.running ?? 0) > 0 || (status.tasks?.running ?? 0) > 0);
  } catch { return false; }
}

/** host.json's switch for the built-in Tailscale node: on unless it says false (the phones' way to this Mac). */
export function hostTailscaleEnabled(paths: DarwinHostPaths): boolean {
  try { return JSON.parse(readFileSync(join(paths.hostDir, 'host.json'), 'utf8')).tailscaleEnabled !== false; }
  catch { /* not installed yet: on by default */ }
  return true;
}

/** Writes the switch into host.json atomically: the station's health row and the supervisor's next start read it. */
export function setHostTailscaleEnabled(paths: DarwinHostPaths, enabled: boolean): void {
  const file = join(paths.hostDir, 'host.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileAtomic(file, `${JSON.stringify({ ...config, tailscaleEnabled: enabled })}\n`, { mode: readMode(file) });
}

/** The node's name on the tailnet, offered as the login's default: the Mac's own hostname. */
export const macHostName = () => hostname().replace(/\.local$/, '');

/** One tailscale CLI call over the node's own socket: the release's CLI, no host state in the adapter. */
export function darwinTailscaleCli(paths: DarwinHostPaths, run: Run = runFile): TailscaleCli {
  return async args => {
    const r = await run(tailscaleCliPath(paths.install), ['--socket', tailscaleSocket(paths.state), ...args]);
    return { code: r.code, stdout: r.stdout, stderr: '' };
  };
}

/** Starts the app-supervised AIHub and station after clearing a previous run's children and resuming an interrupted operation. */
export async function startDarwinHost(paths: DarwinHostPaths, onCrashLoop: () => void, deps = {
  supervise: superviseDarwinHost, clear: clearStaleChildren, resume: resumeInterruptedOp,
}) {
  const port = hostPort(paths);
  const aihubPort = hostAihubPort(paths);
  await deps.clear(paths, port);
  deps.resume(paths);
  const env = { HOME: paths.home, PATH: systemPath, LANG: 'en_US.UTF-8' };
  // The supervisor asks every tick, so the switch is read at most once a second: a write takes effect right away
  // without a file read per poll.
  let switchRead = 0;
  let nodeOn = hostTailscaleEnabled(paths);
  const nodeSwitch = () => {
    if (Date.now() - switchRead >= 1_000) { nodeOn = hostTailscaleEnabled(paths); switchRead = Date.now(); }
    return nodeOn;
  };
  return deps.supervise({
    holdPath: paths.hold,
    aihubPort,
    logDir: darwinHostLogDir(paths),
    hostOpActive: () => hostOpActive(paths),
    onCrashLoop,
    // An uninstall takes the release away before the hold file: nothing may start (and write its log) after that.
    command: service => !existsSync(paths.current) ? undefined : service === 'aihub' ? {
      file: join(paths.current, 'bin/pf'),
      args: ['aihub', '--data-dir', join(paths.state, 'aihub/data'), '--listen', `127.0.0.1:${aihubPort}`],
      options: { cwd: '/', env: { ...env, PF_AIHUB_BUILTIN: '1' } },
    } : service === 'station' ? {
      file: join(paths.current, 'runtime/bin/node'),
      args: [`--env-file=${join(paths.hostDir, 'station.env')}`, join(paths.current, 'station/station.mjs')],
      options: { cwd: '/', env: { HOME: paths.home } },
    } : nodeSwitch() ? {
      file: join(paths.current, 'tailscale', 'tailscaled'),
      args: tailscaledArgs(paths.state),
      options: { cwd: '/', env: { HOME: paths.home } },
    } : undefined,
  });
}

/** Holds the app awake (not the lid) while `busy` says work runs; checked every `ms`. */
export function powerGuard(busy: () => Promise<boolean>, blocker: { start(type: 'prevent-app-suspension'): number; stop(id: number): void },
  every = (ms: number, tick: () => void) => { const t = setInterval(tick, ms); return () => clearInterval(t); }, ms = 30_000) {
  let id: number | undefined;
  const check = async () => {
    const on = await busy().catch(() => false);
    if (on && id === undefined) id = blocker.start('prevent-app-suspension');
    else if (!on && id !== undefined) { blocker.stop(id); id = undefined; }
  };
  void check();
  const stop = every(ms, () => void check());
  return () => { stop(); if (id !== undefined) blocker.stop(id); id = undefined; };
}

export type DarwinMenuState = {
  phase: 'absent' | 'unfinished' | 'running' | 'crashing' | 'operating';
  paused: boolean; openAtLogin: boolean; step?: string; offer?: string; previous?: string;
  /** A development client with a non-development host installed: the host needs reinstalling. */
  reinstall?: boolean;
  /** The installed host's next package is on its way, before the operation's own steps. */
  downloading?: { received?: number; total?: number };
  /** The app's own update is on its way; the host works on. */
  appUpdate?: AppUpdateView;
};
export type DarwinMenuActions = {
  cancelAppUpdate(): void; open(): void; pause(paused: boolean): void; openAtLogin(on: boolean): void; install(): void; rollback(): void; uninstall(): void; quit(): void;
};

const phaseText = { absent: '本机主机未安装', unfinished: '本机主机安装没有完成', running: '本机主机运行中', crashing: '本机主机反复崩溃，正在重启', operating: '主机操作进行中' };

const percent = ({ received, total }: { received?: number; total?: number }) => received !== undefined && total ? ` ${Math.floor(received / total * 100)}%` : '';

export function darwinMenuItems(s: DarwinMenuState, a: DarwinMenuActions, appName: string = 'Polyforge'): MenuItemConstructorOptions[] {
  const idle = s.phase === 'running' || s.phase === 'crashing';
  const free = idle && !s.downloading;
  const head = s.appUpdate ? s.appUpdate === 'preparing' ? '正在准备应用更新…' : `正在下载应用更新…${percent(s.appUpdate)}` :
    idle && s.downloading ? `正在下载更新…${percent(s.downloading)}` :
    s.phase === 'operating' && s.step ? `${phaseText.operating}：${s.step}` : s.phase === 'running' && s.paused ? '本机主机已暂停接活' : phaseText[s.phase];
  return [
    { label: head, enabled: false },
    ...(s.appUpdate ? [{ label: '取消更新', click: () => a.cancelAppUpdate() }] : []),
    { label: `打开 ${appName}`, click: () => a.open() },
    { type: 'separator' },
    ...(idle ? [{ label: s.paused ? '恢复接活' : '暂停接活', click: () => a.pause(!s.paused) }] : []),
    ...(s.phase === 'absent' || s.phase === 'unfinished' ?
      [{ label: s.phase === 'absent' ? '安装本机主机' : '重新安装本机主机', click: () => a.install() }] :
      s.offer && free ? [
        ...(s.reinstall ? [{ label: '本机主机需要重装', enabled: false }] : []),
        { label: s.reinstall ? `重新安装本机主机到 ${s.offer}` : `更新本机主机到 ${s.offer}`, click: () => a.install() },
      ] : []),
    ...(s.previous && free ? [{ label: `回到上一版本 ${s.previous}`, click: () => a.rollback() }] : []),
    ...(free ? [{ label: '卸载本机主机…', click: () => a.uninstall() }] : []),
    { label: '开机自启', type: 'checkbox', checked: s.openAtLogin, click: () => a.openAtLogin(!s.openAtLogin) },
    { type: 'separator' },
    { label: '退出（停止本机主机）', click: () => a.quit() },
  ];
}

/** The engine's last `pf daemon:` verdict since the latest supervisor start marker, plus the log tail. */
export function stationLogExcerptText(text: string, lines = 20): string {
  const all = text.split('\n').filter(line => line.trim() !== '');
  const marker = all.findLastIndex(line => SERVICE_START_MARKER_RE.test(line));
  const recent = marker >= 0 ? all.slice(marker + 1) : all;
  const tail = all.slice(-lines);
  const verdict = recent.filter(line => line.startsWith('pf daemon:')).at(-1);
  return `${verdict !== undefined && !tail.includes(verdict) ? `${verdict}\n` : ''}${tail.join('\n')}`.slice(0, 8_000);
}

/** The station log as a failure view shows it: the engine's own verdict (its last `pf daemon:` line) and the tail. */
export function stationLogExcerpt(paths: DarwinHostPaths, lines = 20): string {
  let text = '';
  try { text = readFileSync(join(darwinHostLogDir(paths), 'station.log'), 'utf8'); } catch { return ''; }
  return stationLogExcerptText(text, lines);
}

/** A log's last lines — hostop's own words for why it never came up. */
export function hostLogTail(logFile: string, lines: number): string {
  try { return readFileSync(logFile, 'utf8').split('\n').filter(line => line.trim() !== '').slice(-lines).join('\n'); } catch { return ''; }
}

/** `pf pause --host` / `pf resume --host` on the running release; resolves whether the host is idle. */
export async function setHostPaused(paths: DarwinHostPaths, paused: boolean, run: Run = runFile): Promise<boolean> {
  const r = await run(join(paths.current, 'bin/pf'), [...hostPfFlags(paths), '--json', paused ? 'pause' : 'resume', '--host']);
  if (r.code !== 0) throw new Error(paused ? '无法暂停本机主机。' : '无法恢复本机主机。');
  try { return JSON.parse(r.stdout).idle === true; } catch { return false; }
}
