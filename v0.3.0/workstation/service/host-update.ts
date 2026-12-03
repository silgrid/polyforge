import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, record } from './http.ts';
import { pfEnv } from './pf-run.ts';
import {
  bundleBootstrap, bundleSupervised, bundleVersionPattern as versionPattern, homePage, hostKind, hostRoute, imageChannelFile,
  linuxUpgradeCommand, macInstallCommand, readImageChannel, stationLauncher,
} from './supervisor.ts';
import { processStat } from './tool-install.ts';

// The page's update of its own host, for a host the app reaches over HTTP(S) only (a remote Linux host, a browser):
// POST /api/host/update {version} runs the Bundle bootstrap's own `upgrade <version>` — the command an owner runs with
// `docker exec <station> node /opt/polyforge/bootstrap/bundle.mjs upgrade <version>` — and GET reports it. The
// bootstrap's supervisor does the update itself (stage 1, workstation/launcher/supervise.mjs): the channel and its signature, the
// staging, the maintenance lease on the install-time origin, the daemon drain, the restart on the new release and the
// rollback. That restart stops this station, so the command runs detached in a session of its own (setsid), its output
// in files under <state>/host-update/: run.json (its pid and start time), result.json (the command's one JSON line) and
// update.log (this station's start line, then the command's fixed diagnostic codes). The station that answers next
// reads the outcome there. One update runs at a time; with terminals running the page asks first, as the Mac's local
// update does, and closes them by sending `closeTerminals: true`.
//
// GET also says when the host still takes its updates from the old channel (`channel.legacy`): an image of dev.22–25,
// whose channel.json names the old server, running this Bundle under its old launcher (no PF_STATION_LAUNCHER,
// boot/CONTRACT.md §I6.1). That launcher keeps updating from the old server's dev2 copy, which freezes after M; only a
// new Mac app or the new Linux installer's --upgrade moves the host to the new channel, so the page shows the banner
// with the way there (plan-v2 §3.4, M-design §5).

export const hostUpdateRoute = '/api/host/update';
/** The bootstrap's reasons are fixed codes (launcher/common.mjs Failure); anything else is not passed on. */
const reasonPattern = /^[a-z][a-z0-9-]{0,63}$/;
const outcomes = new Set(['upgraded', 'rolled-back', 'unchanged', 'recovery-required']);
const logLines = 20;
const logTail = 16 * 1024;

type HostUpdateResult = {
  /** The bootstrap's outcome; `unknown` when the command ended without one (killed, or the bootstrap failed). */
  status: 'upgraded' | 'rolled-back' | 'unchanged' | 'recovery-required' | 'unknown';
  /** The version the host runs after it, as the bootstrap reported it. */
  version: string | null;
  reason?: string;
};

export type HostUpdateStatus =
  | { phase: 'idle' }
  | { phase: 'running'; id: string; version: string; startedAt: number;
      /** `switching` once the update holds the maintenance lease or this station started after it (the restart). */
      step: 'downloading' | 'switching'; log: string[] }
  | { phase: 'done'; id: string; version: string; startedAt: number; result: HostUpdateResult; log: string[] };
/** GET /api/host/update: the update's status, with `channel.legacy` on a host still on the old channel (transition code). */
export type HostUpdateView = HostUpdateStatus & { channel?: { legacy: LegacyChannel } };

type Run = { id: string; version: string; pid: number; start?: string; startedAt: number };

/**
 * Transition code (plan-v2 §3.4 / plan v1 §8): the old channel's server, which dev.22–25 images name in their
 * channel.json. Delete legacyOrigin, LegacyChannel, legacyChannel, the `channel` field (with its test in
 * test/host-update.test.ts and its README sentence) when the old server retires, its three conditions all met: every
 * host on the owner's install list shows the new channel; 14 days without a /bundle/dev2/…/manifest.json request
 * there; three full releases after M.
 */
const legacyOrigin = 'http://34.84.200.247:30081';
/** What the banner needs: the old origin, the home page, and the command that moves this host to the new channel. */
export type LegacyChannel = { origin: string; home: string; platform: 'mac' | 'linux'; command: string; dataDir: string | null };

/** The terminals an update closes (workspace-shell.ts). */
type Terminals = { readonly running: number; closeAll(): Promise<number> };

function readRecord(path: string, limit: number): Record<string, unknown> | undefined {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length <= limit ? record(JSON.parse(text)) : undefined;
  } catch { return; }
}

export function createHostUpdate({ state, terminals, maintaining, bootstrap = bundleBootstrap,
  stationStartedAt = performance.timeOrigin, channelFile = imageChannelFile, env = process.env, host = {} }: {
  /** The station's state directory (PF_STATION_STATE), the bootstrap's too: <state>/components holds its control socket. */
  state: string;
  terminals: Terminals;
  /** Whether a maintenance lease is held or being taken (station.ts): the update has reached its switch. */
  maintaining: () => boolean;
  /** The bootstrap to run; tests point it at a fake. */
  bootstrap?: string;
  /** When this station started (epoch ms): one that started after the update began is the restarted one. */
  stationStartedAt?: number;
  /** The image's channel.json; tests point it at a fixture. */
  channelFile?: string;
  /** Where PF_STATION_LAUNCHER comes from; tests pass their own. */
  env?: NodeJS.ProcessEnv;
  /** PF_STATION_STATE_HOST and PF_STATION_WORKSPACE_HOST (config.ts): whether this is a Linux host, and its data directory. */
  host?: { stateHost?: string | null; workspaceHost?: string | null };
}) {
  const directory = join(state, 'host-update');
  const runFile = join(directory, 'run.json');
  const resultFile = join(directory, 'result.json');
  const logFile = join(directory, 'update.log');
  let starting = false;

  function readRun(): Run | undefined {
    const value = readRecord(runFile, 4096);
    if (!value || typeof value.id !== 'string' || typeof value.version !== 'string' || !versionPattern.test(value.version) ||
        !Number.isSafeInteger(value.pid) || (value.pid as number) < 1 || typeof value.startedAt !== 'number' ||
        (value.start !== undefined && typeof value.start !== 'string')) return;
    return value as Run;
  }

  function alive(run: Run): boolean {
    const stat = processStat(run.pid);
    // A zombie (Z) or dead (X) process has ended: its parent has not reaped it yet.
    return !!run.start && stat?.start === run.start && stat.state !== 'Z' && stat.state !== 'X';
  }

  /** The last lines of the update's log, printable text only. */
  function log(): string[] {
    let text = '';
    try {
      const raw = readFileSync(logFile);
      text = raw.subarray(Math.max(0, raw.length - logTail)).toString('utf8');
    } catch { return []; }
    return text.split('\n').map(line => line.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)).filter(Boolean).slice(-logLines);
  }

  function result(lines: string[]): HostUpdateResult {
    const value = readRecord(resultFile, 4096);
    const status = value?.status;
    const version = value?.version;
    const reason = value?.reason;
    if (typeof status === 'string' && outcomes.has(status) && (version === null || (typeof version === 'string' && versionPattern.test(version))) &&
        (reason === undefined || (typeof reason === 'string' && reasonPattern.test(reason)))) {
      return { status: status as HostUpdateResult['status'], version, ...(reason !== undefined && { reason }) };
    }
    // No outcome: the command was killed, or the bootstrap refused before it had one (its last line is the code).
    const code = lines.slice(1).at(-1);
    return { status: 'unknown', version: null, reason: code && reasonPattern.test(code) ? code : 'runner-lost' };
  }

  /** Transition code, see legacyOrigin: the old channel, when this host still takes its updates from it. */
  function legacyChannel(): LegacyChannel | undefined {
    if (stationLauncher(env)) return;
    const channel = readImageChannel(channelFile);
    if (channel?.format !== 'legacy' || channel.origin !== legacyOrigin) return;
    const { platform, dataDir } = hostKind(host);
    return { origin: channel.origin, home: homePage, platform,
      command: platform === 'mac' ? macInstallCommand : linuxUpgradeCommand(dataDir), dataDir };
  }

  function view(): HostUpdateView {
    const legacy = legacyChannel();
    return { ...status(), ...(legacy && { channel: { legacy } }) };
  }

  function status(): HostUpdateStatus {
    const run = readRun();
    if (!run) return { phase: 'idle' };
    const lines = log();
    const shown = { id: run.id, version: run.version, startedAt: run.startedAt };
    if (alive(run)) {
      return { phase: 'running', ...shown, step: maintaining() || stationStartedAt > run.startedAt ? 'switching' : 'downloading', log: lines };
    }
    return { phase: 'done', ...shown, result: result(lines), log: lines };
  }

  function launch(version: string): void {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    // The runner writes into files of its own run until it has a pid and run.json names it: a start that fails leaves
    // the last update's result and log as they were. They take the usual names once the run is recorded.
    const outPath = `${resultFile}.${id}`;
    const errPath = `${logFile}.${id}`;
    const out = openSync(outPath, 'wx', 0o600);
    let err: number | undefined;
    try {
      err = openSync(errPath, 'wx', 0o600);
      const startedAt = Date.now();
      writeSync(err, `${new Date(startedAt).toISOString()} host update to ${version}\n`);
      // pf's allowlisted environment (no service secret) and the state directory the bootstrap finds its socket under.
      const child = spawn(process.execPath, [bootstrap, 'upgrade', version], {
        cwd: state, env: { ...pfEnv(), PF_STATION_STATE: state }, detached: true, stdio: ['ignore', out, err],
      });
      child.once('error', () => { /* No pid: refused below. */ });
      child.unref();
      if (!child.pid) throw new HttpError(500, '无法启动主机更新。');
      const run: Run = { id, version, pid: child.pid, start: processStat(child.pid)?.start, startedAt };
      const temporary = `${runFile}.${run.id}`;
      writeFileSync(temporary, `${JSON.stringify(run)}\n`, { mode: 0o600 });
      renameSync(temporary, runFile);
      renameSync(outPath, resultFile);
      renameSync(errPath, logFile);
    } finally {
      closeSync(out);
      if (err !== undefined) closeSync(err);
      rmSync(outPath, { force: true });
      rmSync(errPath, { force: true });
    }
  }

  /** GET and POST `{version, closeTerminals?}` of /api/host/update. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostUpdateRoute, 'host update', 256, { get: view, async post(input, verify) {
    const { version, closeTerminals } = input;
    if (Object.keys(input).some(key => key !== 'version' && key !== 'closeTerminals') || typeof version !== 'string' ||
        !versionPattern.test(version) || (closeTerminals !== undefined && typeof closeTerminals !== 'boolean')) {
      throw new HttpError(400, 'Expected a version and optional closeTerminals.');
    }
    verify();
    if (!bundleSupervised(bootstrap, state)) throw new HttpError(409, '此主机不由 Bundle 引导程序运行，不能在应用内更新。');
    const current = status();
    if (starting || current.phase === 'running') throw new HttpError(409, '主机正在更新，请等这次更新结束。', { update: current });
    starting = true;
    try {
      const running = terminals.running;
      if (running && closeTerminals !== true) throw new HttpError(409, `有 ${running} 个终端在运行，更新会关闭它们。`, { terminals: running });
      // A running terminal keeps the maintenance lease busy: the update would stop at maintenance-busy.
      if (running) await terminals.closeAll();
      verify();
      launch(version);
    } finally { starting = false; }
    return [202, status()];
  } });

  return { handle, status: view };
}
