// The station — its engine inside it (CONTRACT 附录 D4) — the component every release runs beside the built-in AIHub
// and tailscaled, and the local requests that check it; ported from the dev.25 runtime.mjs. pfEnv (hub.mjs) gives it
// the container environment without stage 0's PF_BOOT_* variables but with PF_STATION_LAUNCHER (§I1.22 obligation 8,
// 附录 D3); fd 3 never reaches it.
import { execFile, spawn } from 'node:child_process';
import { cp, lstat, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Failure, internalHost, readyMs, stationPort } from './common.mjs';
import { pfEnv } from './hub.mjs';
import { legacyDaemonArgs, pairTask, withMiseShims } from './legacy.mjs';

const run = promisify(execFile);

export function localRequest(options, body, ms = 3000, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { ...options.headers };
    if (raw) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = raw.length;
    }
    const req = request({ ...options, headers, agent: false, signal: AbortSignal.timeout(ms),
      method: raw ? 'POST' : options.method ?? 'GET' }, async response => {
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > limit) throw new Error('response too large');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        const data = response.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : undefined;
        resolve({ status: response.statusCode, headers: response.headers, data, bytes: length });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(raw);
  });
}

// The station accepts only its configured origin (PF_STATION_ORIGIN), HTTP or
// HTTPS alike. Reach it on loopback with that origin's normalized Host and Origin.
export function stationRequest(origin, path, body, cookie, method, timeoutMs) {
  const url = new URL(origin);
  return localRequest({ host: internalHost, port: stationPort, path, method,
    headers: { host: url.host, origin: url.origin, ...(cookie ? { cookie } : {}) } }, body, timeoutMs);
}

/** A request on the station's pf socket (the daemon's routes and keys of dev.28, served by the station's engine). */
export function engineRequest(socketPath, path, body) {
  return localRequest({ socketPath, path }, body);
}

/** The station's pf socket: pfEnv's PF_DAEMON_SOCKET, where the engine listens. */
export const engineSocket = location => join(location.data, 'daemon.sock');

/**
 * Which station serves the pf socket: the station process this launcher started holds it itself (the engine runs in
 * that process and listens there), so the identity is that child's pid and the socket's inode — another writer
 * answering in its place, or a socket left behind, is a different identity.
 */
export async function engineIdentity(location, station) {
  const socket = engineSocket(location);
  const info = await lstat(socket, { bigint: true });
  if (!info.isSocket() || !station?.proc?.pid || station.exited) throw new Failure('daemon-unconfirmed');
  return { socket, identity: `${station.proc.pid}:${info.dev}:${info.ino}` };
}

export function statusReady(response, pfVersion) {
  return response.status === 200 && response.data?.version === pfVersion && response.data.shutting_down === false &&
    Array.isArray(response.data.jobs) && Array.isArray(response.data.cells);
}

export function idleStatus(data) {
  const counts = [data.queue?.pending, data.queue?.running, data.tasks?.running, data.background_model_calls?.running];
  if (!counts.every(count => Number.isSafeInteger(count) && count >= 0) || !data.cells.length ||
      data.cells.some(cell => !Number.isSafeInteger(cell.pending) || !Number.isSafeInteger(cell.running))) {
    throw new Failure('daemon-idle-unconfirmed');
  }
  // A settled `pf pause` (status `paused`, `pause_settled: true` — its close finished) holds no agent, no slot and
  // no pending hub call; the daemon's upgrade drain judges the same. Any other job keeps the daemon busy.
  return data.jobs.every(job => job?.status === 'paused' && job.pause_settled === true) &&
    counts.every(count => count === 0) && data.cells.every(cell => cell.pending === 0 && cell.running === 0);
}

export function child(executable, args, options, stdio = 'ignore') {
  // Product processes can include user-supplied data in output. Keep upgrade
  // CLI responses and bootstrap logs to fixed diagnostic codes.
  const proc = spawn(executable, args, { ...options, stdio });
  const task = { proc, exited: false };
  task.done = new Promise(resolve => {
    const done = () => { task.exited = true; resolve(); };
    proc.once('exit', done);
    proc.once('error', done);
  });
  return task;
}

// One SIGTERM per process however often a stop is asked for: a second one ends the station's engine shutdown at once
// (the engine's one-shot handler restores the default disposition, as Go's did).
export function terminate(task) {
  if (!task || task.exited || task.terminated) return;
  task.terminated = true;
  task.proc.kill('SIGTERM');
}

export async function untilReady(test, alive, deadline) {
  while (alive() && performance.now() < deadline) {
    try { if (await test() && alive() && performance.now() < deadline) return; }
    catch { /* The listener does not exist until startup reaches it. */ }
    await delay(200);
  }
  throw new Failure('component-health-failed');
}

/** The station's entry in a release (CONTRACT 附录 D: bundle/build-station.mjs builds it). */
export const stationEntry = 'station/station.mjs';
/** How long one start of the station may take to serve its pages and its pf socket. */
export const stationReadyMs = readyMs(20_000);
/** How often the launcher looks at a degraded station's pf socket (its engine retries on its own, F1). */
export const engineWatchMs = 5000;
/** The delay before a committed release starts its station again after FAILURES failed starts in a row: 1 s, doubling, 60 s at most. */
export const stationRetryMs = failures => Math.min(1000 * 2 ** Math.max(0, failures - 1), 60_000);

/**
 * Starts `selected`'s station into `st` ({phase, pfVersion, web, task, identity, reason}): bin/pf's version first (the
 * one the station's /status must report), the Web files projected into a private tree, then the station with the
 * engine's launch flags — the ones `pf supervise` gave the daemon (--config, --data-dir, --workflows-dir) — until its
 * page, its login and its pf socket answer, all from that one process, within stationReadyMs. A start that does not
 * throws component-health-failed and leaves the verdict in st.reason: station-exited (the process ended),
 * station-engine-down (the pages answer, the pf socket does not: the engine refused its start, F1, and the station
 * serves on without it), or station-not-ready (anything else at the deadline).
 */
export async function startStation(st, location, selected, origin) {
  const source = join(location.releases, selected.id);
  const pf = join(source, 'bin/pf');
  const env = pfEnv(location, pf);
  st.phase = 'pf-version';
  const { stdout } = await run(pf, ['--json', 'version'], { env, timeout: 4000, maxBuffer: 16_384 });
  st.pfVersion = JSON.parse(stdout).version;
  if (typeof st.pfVersion !== 'string' || !st.pfVersion) throw new Failure('component-health-failed');
  // readConfig requires the Web root to be disjoint from the original session
  // state root. Project the selected Web files into a private ephemeral tree.
  st.phase = 'web-stage';
  st.web = await mkdtemp(join(tmpdir(), 'polyforge-web-'));
  await cp(join(source, 'web'), st.web, { recursive: true });
  const deadline = performance.now() + stationReadyMs;
  const station = { cwd: join(source, 'station'), env: { ...env, PF_STATION_PASSWORD: process.env.PF_STATION_PASSWORD,
    PF_STATION_HOST: internalHost, PF_STATION_PORT: String(stationPort), PF_STATION_WEB: st.web, PF_STATION_PF: pf } };
  if (selected.foster) {
    // Transition (附录 B3, legacy.mjs): a fostered dev.22–25 release, its daemon first, then station/src.ts.
    st.phase = 'daemon-readiness';
    const daemon = child(pf, legacyDaemonArgs(location, source), { env: withMiseShims(env) });
    st.task = pairTask(daemon);
    try {
      await untilReady(async () => statusReady(await engineRequest((await engineIdentity(location, st.task)).socket, '/status'), st.pfVersion),
        () => !st.task.exited, deadline);
    } catch (error) {
      st.reason = st.task.exited ? 'station-exited' : 'station-engine-down';
      throw error;
    }
    st.phase = 'station-readiness';
    st.task = pairTask(daemon, child(process.execPath, ['--disable-warning=ExperimentalWarning', join(source, 'station/src.ts')], station));
  } else {
    st.phase = 'station-readiness';
    st.task = child(process.execPath, ['--disable-warning=ExperimentalWarning', join(source, stationEntry),
      '--config', location.config, '--data-dir', location.data, '--workflows-dir', join(source, 'workflows')], station);
  }
  // What the last look saw: the pages (login and /app/) and the engine (its pf socket's /status).
  let pages = false;
  try {
    await untilReady(async () => {
      pages = false;
      const auth = await stationRequest(origin, '/api/web-auth');
      const web = await stationRequest(origin, '/app/', undefined, undefined, 'HEAD');
      pages = auth.status === 200 && auth.data?.enabled === true && auth.data.authenticated === false && web.status === 200 &&
        Number(web.headers['content-length']) > 0;
      const engine = await engineIdentity(location, st.task);
      const ready = pages && statusReady(await engineRequest(engine.socket, '/status'), st.pfVersion);
      if (ready) st.identity = engine.identity;
      return ready;
    }, () => !st.task.exited, deadline);
  } catch (error) {
    st.reason = st.task.exited ? 'station-exited' : pages ? 'station-engine-down' : 'station-not-ready';
    throw error;
  }
}

/**
 * Stops the station (SIGTERM: its engine shuts down, W72, then it exits) and waits up to 65 s, then until nothing
 * answers on the pf socket: a competing writer is never started beside one still serving it.
 */
export async function stopStation(st, location) {
  if (!st) return;
  terminate(st.task);
  const deadline = performance.now() + 65_000;
  // A fostered legacy release's pair is gone once both its processes are (legacy.mjs).
  let gone = !st.task;
  void (st.task?.stopped ?? st.task?.done)?.then(() => { gone = true; });
  await untilReady(async () => {
    if (!gone) return false;
    try { await engineRequest(engineSocket(location), '/status'); return false; }
    catch (error) { return ['ENOENT', 'ECONNREFUSED'].includes(error.code); }
  }, () => true, deadline);
  if (st.web) await rm(st.web, { recursive: true, force: true }).catch(() => {});
}

export function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...args, () => { server.off('error', reject); resolve(); });
  });
}

// The container ingress: every connection piped to the station as it is. Both legs send each write at once (no Nagle):
// a session's event stream is many small frames, and Nagle would hold each one back until the last is acknowledged.
// `station`: where it pipes to, the station's own port but in a test.
export function ingress(station = { host: internalHost, port: stationPort }) {
  const peers = new Set();
  let enabled = false;
  const proxy = createServer(downstream => {
    if (!enabled) return downstream.destroy();
    const upstream = createConnection(station);
    downstream.setNoDelay(true);
    upstream.setNoDelay(true);
    peers.add(downstream);
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.once('close', () => { peers.delete(downstream); upstream.destroy(); });
    upstream.once('close', () => downstream.destroy());
    downstream.pipe(upstream).pipe(downstream);
  });
  return { proxy, expose() { enabled = true; }, hide() {
    enabled = false;
    for (const peer of peers) peer.destroy();
  } };
}
