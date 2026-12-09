// Stage 1, the resident supervisor (boot/CONTRACT.md §I1.8: stage 0 runs `node <release>/station/launcher/supervise.mjs`
// with PF_BOOT_* and fd 3). It runs the release's components — the built-in AIHub, tailscaled and the station (its
// engine inside it, CONTRACT 附录 D4) behind the ingress — answers the control socket, and asks stage 0 for a switch by
// exiting 75 once the transition is recorded (§I1.22). Ported from the dev.25 runtime.mjs `supervise`; what moved to
// stage 0 (selection writes, seed install, candidate boot and its health gate, pruning) is gone from here.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { check, readChannel, readDevChannel, updateManifest } from './channel.mjs';
import { developmentVersion } from './dev-channel-pin.mjs';
import { bootRelease, bootstrapDir, busyDetail, diagnostic, Failure, ingressPort, newer, paths, reasonOf, ref, underStage0, utcStamp, versionParts,
  writeAtomic } from './common.mjs';
import { engineIdentity, engineRequest, engineWatchMs, idleStatus, ingress, listen, startStation, stationRequest, stationRetryMs,
  statusReady, stopStation, terminate, untilReady } from './components.mjs';
import { containerEngine } from './container-engine.mjs';
import { controlServer } from './control.mjs';
import { openHealth } from './health.mjs';
import { checkTimeout, commitHub, deleteHub, hubAddress, hubLogLine, hubPaths, hubRetryable, hubSnapshotFits, hubStartAnswerMs, hubStopMs,
  issueIdentity, keyProbe, keyVerdict, listQuarantine, listSnapshots, logTail, probeHubKey, purgeQuarantine, readHubState,
  readJournal, refuseUnsettledHub, releasePf, repairHub, restoreFits, restoreSnapshot, resumeRestore, revertHub, rollbackHub,
  settleQuarantine, snapshotForUpgrade, snapshotPattern, startHub, storeVerdict, sweepTrash, bindHubKey, upgradeSnapshot,
  writeHubFile, pfEnv } from './hub.mjs';
import { adoptLegacyHome } from './legacy-home.mjs';
import { stage } from './release.mjs';
import { seedRefusal } from './switch.mjs';
import { backendState, readRemote, spawnTailscaled, tailscaleDirs, tailscalePaths, tailscaleRelease, tsHostnamePattern,
  tsReadyMs, tsRetryable, tsSettled, tsStopMs } from './tailscale.mjs';
import { readSelection, readTransition, requestTransition, settleTransition } from './transition.mjs';

const run = promisify(execFile);
const location = paths();
const self = bootRelease();
const health = openHealth();

// The transition this start concerns (PF_BOOT_TRANSITION, §I1.8) and what stage 0 started this release as.
function startRole() {
  const t = self.transition ? readTransition(location) : null;
  const mine = t && t.id === self.transition ? t : null;
  const candidate = !!mine && mine.phase === 'trial' && mine.to.id === self.id && ['trial', 'revert', 'fallback'].includes(self.mode);
  const rollback = !!mine && ['rolled-back', 'rejected'].includes(mine.phase) && mine.from.id === self.id;
  const committed = !!mine && mine.phase === 'committed' && mine.to.id === self.id;
  return { mine, candidate, rollback, committed };
}

async function prepareDirs() {
  await mkdir(dirname(location.config), { mode: 0o700, recursive: true });
  await mkdir(location.data, { mode: 0o700, recursive: true });
  await mkdir(location.aihub, { mode: 0o700, recursive: true });
  try { await (await open(location.config, 'wx', 0o600)).close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

async function supervise() {
  const origin = process.env.PF_STATION_ORIGIN;
  const frontend = ingress();
  const hubFiles = hubPaths(location);
  const role = startRole();
  let mine = role.mine;
  // The station process and what startStation found: {phase, pfVersion, web, task, identity, reason}.
  let station;
  // What launcher-status reports of it: state starting|running|degraded|failed; when degraded, the verdict
  // station-engine-down; when failed, the verdict (reason), the failed starts in a row and the delay before the next one
  // (stationRetryMs); readyAt for the reset after 60 s of running.
  let stationRun = { state: 'starting', failures: 0, readyAt: 0 };
  // A trial (this release a candidate whose switch has not committed): its station must serve its engine too.
  const inTrial = () => role.candidate && !!mine && mine.phase === 'trial' && mine.to.id === self.id;
  // The station serves its pf socket: not degraded (an engine that refused its start, the pages up without it).
  const engineServing = () => stationReady() && !station.degraded;
  let stopping = false;
  // READY went to stage 0 (publish): its 1800 s cap no longer bounds a hub start.
  let readySent = false;
  // A switch was recorded: everything is stopped and the process exits 75 once the request is answered.
  let switching;
  let recovering = false;
  let operation;
  let retry;
  let control;
  const connections = new Set();
  // The hub process and what the status reports: phase starting|running|failed|stopped, the failure's code; checking
  // while `pf aihub check` runs before a start, notice aihub-check-timeout when that check outran its bound.
  const hub = { task: undefined, phase: 'stopped', reason: undefined, timer: undefined, backoff: 5000, startedAt: 0,
    checking: false, notice: undefined };
  // The 401 probe (keyVerdict): its timer and this run's reissue times (an owner's start counts afresh).
  const probe = { timer: undefined, reissues: [] };
  // trash/'s background removal (a purge's, or what a kill left): one at a time, once more when asked meanwhile.
  let sweeping;
  let sweepAgain = false;
  let usage;
  let measuring;
  let remeasure = false;
  // tailscaled: the process, the version it runs (or last tried), phase starting|running|stopped, a failure's code.
  const tsFiles = tailscalePaths(location);
  const ts = { task: undefined, version: undefined, phase: 'stopped', reason: undefined, timer: undefined,
    backoff: 5000, startedAt: 0 };
  // The one tailscale start|stop|restart (or backoff retry) under way. Apart from `operation`: a Bundle upgrade and
  // a tailscale command never wait on each other.
  let tsOperation;
  const halted = () => stopping || !!switching;
  // Kiri, the container engine (container-engine.mjs): tailscaled's rules, through the image's engine gate.
  const engine = containerEngine(location, { halted });

  function shutdown() {
    if (stopping) return;
    stopping = true;
    frontend.hide();
    frontend.proxy.close();
    control?.close();
    for (const socket of connections) socket.destroy();
    clearTimeout(retry);
    clearTimeout(hub.timer);
    clearTimeout(probe.timer);
    clearTimeout(ts.timer);
    // Stage 0 stops by SIGTERM to the whole process group (CONTRACT §I1.20, P): the station got its one SIGTERM with
    // this one. A second from here would end its engine's shutdown (W72) at once (terminate sends at most one).
    if (station?.task) station.task.terminated = true;
    // One SIGTERM for tailscaled, from stopTailscaled: an operation under way sees `stopping` and gives up first.
    void Promise.allSettled([
      Promise.resolve(operation).catch(() => {}).then(() => stopStation(station, location)).catch(() => {}).then(stopHub),
      Promise.resolve(tsOperation).catch(() => {}).then(stopTailscaled),
      engine.stop(),
    ]).finally(() => process.exit(0));
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  const stationReady = () => !!station?.task && !station.task.exited;

  // SIGTERM, then SIGKILL after 15 s. The store's lock is free once it returns.
  async function stopHub() {
    clearTimeout(hub.timer);
    hub.timer = undefined;
    const task = hub.task;
    hub.task = undefined;
    if (hub.phase !== 'failed') hub.phase = 'stopped';
    if (!task || task.exited) return;
    task.proc.kill('SIGTERM');
    const kill = setTimeout(() => task.proc.kill('SIGKILL'), hubStopMs);
    await task.done;
    clearTimeout(kill);
  }

  // The station (its engine), then the hub.
  async function stop() {
    frontend.hide();
    await stopStation(station, location);
    station = undefined;
    await stopHub();
  }

  function watchHub(task) {
    void task.done.then(() => {
      if (hub.task !== task || halted()) return;
      hub.task = undefined;
      hub.phase = 'failed';
      hub.reason = 'aihub-start-failed';
      diagnostic('aihub-exited');
      // Backoff as pf supervise: 5 s, doubling to 60 s, reset after 60 s of running.
      if (performance.now() - hub.startedAt >= 60_000) hub.backoff = 5000;
      scheduleHubRestart();
    });
  }

  function scheduleHubRestart() {
    if (halted() || hub.timer) return;
    const wait = hub.backoff;
    hub.backoff = Math.min(hub.backoff * 2, 60_000);
    hub.timer = setTimeout(() => {
      hub.timer = undefined;
      if (halted() || hub.task || !readHubState(location).enabled) return;
      if (operation) return scheduleHubRestart();
      operation = (async () => {
        await ensureHub('restart');
        if (engineServing()) await bindKey('restart');
      })().catch(() => {}).finally(finishOperation);
    }, wait);
  }

  // mode: strict (a candidate whose hub ran before the switch: a failure fails its start), start (the start command:
  // a failure answers it), lenient or restart (a failure leaves the hub failed and the station running). `reissue`:
  // the 401 policy's restart (startHub reissues the key first).
  async function ensureHub(mode, { reissue = false } = {}) {
    if (!readHubState(location).enabled) return;
    if (hub.task && !hub.task.exited) return;
    clearTimeout(hub.timer);
    hub.timer = undefined;
    hub.phase = 'starting';
    hub.reason = undefined;
    try {
      // A delete a kill interrupted (quarantine/*.partial) is finished first, at every start: no hub ever starts on what
      // is left of it. While it cannot be, the hub stays failed with aihub-delete-unfinished (not retried by itself).
      try { await settleQuarantine(location, () => sweep()); }
      catch { throw new Failure('aihub-delete-unfinished'); }
      await startHub(location, self, task => { hub.task = task; }, { reissue,
        checking: on => { hub.checking = on; }, notice: code => { hub.notice = code; },
        // Before READY the check has stage 0's READY cap over it and what follows it (review J5, checkTimeout).
        checkTimeout: () => checkTimeout(performance.now(), readySent) });
      if (halted()) throw new Failure('supervisor-stopping');
      hub.phase = 'running';
      hub.startedAt = performance.now();
      watchHub(hub.task);
    } catch (error) {
      const code = reasonOf(error, 'aihub-start-failed');
      await stopHub();
      if (code === 'supervisor-stopping') throw error;
      hub.phase = 'failed';
      hub.reason = code;
      diagnostic(code);
      if (mode === 'strict') throw new Failure(code);
      if (hubRetryable.has(code)) scheduleHubRestart();
      if (mode === 'start') throw new Failure(code);
    }
  }

  async function bindKey(mode) {
    const { identity } = readHubState(location);
    if (!identity || hub.phase !== 'running' || !hub.task || hub.task.exited) return;
    try {
      if (await bindHubKey(location, self, identity)) diagnostic('aihub-key-bound');
      if (hub.reason === 'aihub-identity-failed') hub.reason = undefined;
    } catch {
      hub.reason = 'aihub-identity-failed';
      diagnostic('aihub-identity-failed');
      if (mode === 'start') throw new Failure('aihub-identity-failed');
    } finally {
      // Every start whose key is bound (or was already) is probed once it settled (OD-AR D-9).
      scheduleProbe(mode === 'reissue' ? keyProbe.afterReissueMs : keyProbe.afterStartMs);
    }
  }

  const hubRunning = () => hub.phase === 'running' && !!hub.task && !hub.task.exited;

  function scheduleProbe(ms) {
    clearTimeout(probe.timer);
    if (halted()) return;
    probe.timer = setTimeout(() => {
      probe.timer = undefined;
      void probeKey().catch(() => {});
    }, ms);
  }

  // The default Cell's row of the engine's /status (draining while a connection rotation is pending), or undefined.
  async function defaultCellRow() {
    const answer = await engineRequest((await engineIdentity(location, station.task)).socket, '/status');
    return answer.status === 200 && Array.isArray(answer.data?.cells) ? answer.data.cells.find(item => item?.profile === 'default') : undefined;
  }

  // One probe of the default Cell's key (keyVerdict), then the next in 10 minutes. Skipped while another operation
  // runs, the hub or the engine does not serve, a key still waits in .issue/ for its binding, another failure holds
  // the hub, or the default Cell drains for a rotation (its old key's 401 is expected then).
  async function probeKey() {
    scheduleProbe(keyProbe.everyMs);
    if (halted() || operation || !hubRunning() || !engineServing() || existsSync(hubFiles.key)) return;
    if (hub.reason && hub.reason !== 'aihub-key-rejected') return;
    const cell = await defaultCellRow().catch(() => undefined);
    if (!cell || cell.draining === true) return;
    const answer = await probeHubKey(location);
    if (halted() || operation || !hubRunning()) return;
    const verdict = keyVerdict(answer, probe.reissues, Date.now());
    if (verdict.clear && hub.reason === 'aihub-key-rejected') hub.reason = undefined;
    if (verdict.rejected && !hub.reason) {
      hub.reason = 'aihub-key-rejected';
      diagnostic('aihub-key-rejected');
      await hubLogLine(location, `hub-key: rejected (AUTH-401), ${keyProbe.limit} reissues spent`);
    }
    if (!verdict.reissue) return;
    probe.reissues.push(Date.now());
    operation = reissueKey(verdict.reissue).catch(() => {}).finally(finishOperation);
  }

  // The hub stopped (no busy check: under a 401 its work is stuck anyway), the same-named key reissued for the same
  // administrator, the hub started and the key bound — a rotation of the same user, probed again 30 s later.
  async function reissueKey(n) {
    diagnostic('aihub-key-reissue');
    await hubLogLine(location, `hub-key: rejected (AUTH-401), reissue ${n}/${keyProbe.limit}`);
    await stopHub();
    await ensureHub('restart', { reissue: true });
    if (engineServing()) await bindKey('reissue');
  }

  function sweep() {
    if (sweeping) { sweepAgain = true; return; }
    sweeping = sweepTrash(location).catch(() => {}).finally(() => {
      sweeping = undefined;
      if (sweepAgain && !halted()) { sweepAgain = false; sweep(); }
    });
  }

  // mode: strict | lenient (see ensureHub), or station: restart the station only.
  async function boot(mode = 'lenient') {
    if (halted()) throw new Failure('supervisor-stopping');
    if (mode !== 'station') await ensureHub(mode);
    if (halted()) throw new Failure('supervisor-stopping');
    station = {};
    stationRun = { ...stationRun, state: 'starting' };
    try { await startStation(station, location, self, origin); }
    catch {
      if (halted()) throw new Failure('supervisor-stopping');
      station.reason ??= `${station.phase}-failed`;
      diagnostic(station.reason);
      // An engine that refused its start leaves a committed release's pages up, the settings that fix it among them
      // (dev.28's pages ran beside a daemon that was down): degraded, never hidden. The station retries its engine
      // itself; watchEngine sees it come up. A trial still fails.
      if (station.reason !== 'station-engine-down' || inTrial()) throw new Failure('component-health-failed');
      station.degraded = true;
      return;
    }
    if (halted()) throw new Failure('supervisor-stopping');
    await bindKey('boot');
  }

  // A degraded station: its pf socket looked at every engineWatchMs; once its engine serves, the release is running.
  function watchEngine(st) {
    const timer = setInterval(() => {
      if (station !== st || halted() || st.task.exited) return clearInterval(timer);
      if (operation) return;
      void (async () => {
        let engine;
        try {
          engine = await engineIdentity(location, st.task);
          if (!statusReady(await engineRequest(engine.socket, '/status'), st.pfVersion)) return;
        } catch { return; /* Still down. */ }
        if (station !== st || !st.degraded || operation) return;
        clearInterval(timer);
        st.identity = engine.identity;
        st.degraded = false;
        stationRun = { state: 'running', failures: 0, readyAt: performance.now() };
        diagnostic('engine-up');
        operation = bindKey('restart').catch(() => {}).finally(finishOperation);
      })();
    }, engineWatchMs);
  }

  function publish() {
    readySent = true;
    frontend.expose();
    const running = station;
    // Degraded: the pages serve (READY), the engine does not yet.
    diagnostic(running.degraded ? 'ready-degraded' : 'ready');
    void health.ready();
    stationRun = running.degraded ? { state: 'degraded', reason: 'station-engine-down', failures: stationRun.failures, readyAt: performance.now() }
      : { state: 'running', failures: stationRun.failures, readyAt: performance.now() };
    if (running.degraded) watchEngine(running);
    // The hub is not in this race: its failure never restarts the station.
    void running.task.done.then(() => {
      if (station !== running || halted() || operation) return;
      frontend.hide();
      scheduleRestart('station-exited');
    });
  }

  // The station failed its start or stopped (REASON, its verdict): start it again after a delay that grows with the
  // failures in a row (stationRetryMs), counted afresh after 60 s of running.
  function scheduleRestart(reason) {
    if (halted() || recovering || retry) return;
    if (['running', 'degraded'].includes(stationRun.state) && performance.now() - stationRun.readyAt >= 60_000) stationRun.failures = 0;
    const failures = stationRun.failures + 1;
    const wait = stationRetryMs(failures);
    stationRun = { state: 'failed', reason, failures, retryMs: wait, readyAt: stationRun.readyAt };
    retry = setTimeout(() => {
      retry = undefined;
      if (halted() || recovering || operation) return;
      operation = (async () => {
        try {
          frontend.hide();
          await stopStation(station, location);
          station = undefined;
          await boot('station');
          publish();
        } catch {
          process.stderr.write('Workstation components are unavailable. See the station log.\n');
          scheduleRestart(station?.reason ?? 'component-health-failed');
        }
      })().finally(finishOperation);
    }, wait);
  }

  function finishOperation() {
    operation = undefined;
    if (!halted() && station?.task?.exited) {
      frontend.hide();
      scheduleRestart('station-exited');
    }
  }

  // Stops what still runs and leaves: exit 75 after a recorded switch (§I1.11), 1 after a failed start.
  let leaving;
  async function leave(code, fail) {
    if (leaving) return leaving;
    leaving = new Promise(() => {});
    frontend.hide();
    frontend.proxy.close();
    control?.close();
    await stop().catch(() => {});
    await stopTailscaled().catch(() => {});
    await engine.stop().catch(() => {});
    if (fail) {
      diagnostic(fail);
      await health.fail(fail);
    }
    process.exit(code);
  }

  // After the answer to the request that recorded `t` went out (or at once without one): everything is stopped.
  function requestSwitch(t) {
    switching = t;
    diagnostic(`switch-requested-${t.kind}`);
    // The CLI that asked may be gone: leave within 2 s even if its answer never flushes.
    setTimeout(() => void leave(75), 2000).unref();
  }

  // `detail`: what held the station off maintenance (maintenance-busy only), as busyDetail words it.
  const result = (status, reason, detail) => ({ status, version: self.version, ...(reason && { reason }), ...(detail && { detail }) });
  const detailOf = error => error instanceof Failure ? error.extra?.detail : undefined;

  // The steps before a switch interrupts the release (unchanged from dev.25): the engine idle, an earlier switch's
  // restore done, room for the hub snapshot, the station's maintenance lease taken, the engine drained, the lease
  // renewed. `q` records what to undo on a failure (q.cookie, q.leasePossible, q.drainAttempted). The engine answers
  // on the station's pf socket with the daemon's dev.28 routes and keys (/status, /ops/drain), its reason codes kept.
  async function quiesce(q) {
    const engine = await engineIdentity(location, station.task);
    const status = await engineRequest(engine.socket, '/status');
    if (!statusReady(status, station.pfVersion)) throw new Failure('daemon-idle-unconfirmed');
    if (!idleStatus(status.data)) throw new Failure('daemon-busy');
    // The hub's snapshot must fit, and an earlier switch's restore be done, before anything is drained or stopped.
    refuseUnsettledHub(location);
    if (!await hubSnapshotFits(location)) throw new Failure('aihub-snapshot-space');
    const login = await stationRequest(origin, '/api/web-auth', { password: process.env.PF_STATION_PASSWORD });
    q.cookie = login.headers['set-cookie']?.[0]?.split(';', 1)[0];
    if (login.status !== 200 || login.data?.ok !== true || !/^pi_web_session=[a-zA-Z0-9_-]{43}$/.test(q.cookie ?? '')) {
      throw new Failure('maintenance-auth-failed');
    }
    // A lost response may still have acquired the lease. Release it on every pre-restart failure using the same
    // authenticated session.
    q.leasePossible = true;
    const lease = await stationRequest(origin, '/api/workstation/maintenance', { action: 'enter' }, q.cookie);
    if (lease.status === 409) {
      q.leasePossible = false;
      throw new Failure('maintenance-busy', { detail: busyDetail(lease.data?.busy) });
    }
    if (lease.status !== 200 || lease.data?.maintenance !== true) throw new Failure('maintenance-unconfirmed');
    if (halted() || station.task.exited || (await engineIdentity(location, station.task)).identity !== engine.identity) {
      throw new Failure('daemon-changed');
    }
    q.drainAttempted = true;
    const drained = await engineRequest(engine.socket, '/ops/drain', { upgrade: true, force: false });
    if (drained.status !== 200 || drained.data?.upgrading !== true || drained.data.forced !== false) {
      throw new Failure(drained.status === 409 ? 'daemon-drained-busy' : 'daemon-drain-unconfirmed');
    }
    const renewed = await stationRequest(origin, '/api/workstation/maintenance', { action: 'enter' }, q.cookie);
    if (renewed.status !== 200 || renewed.data?.maintenance !== true || halted() || station.task.exited ||
        (await engineIdentity(location, station.task)).identity !== engine.identity) throw new Failure('maintenance-unconfirmed');
  }

  async function releaseLease(q) {
    if (!q.leasePossible) return true;
    try {
      const leave = await stationRequest(origin, '/api/workstation/maintenance', { action: 'leave' }, q.cookie);
      return leave.status === 200 && leave.data?.maintenance === false;
    } catch { return false; /* The station's bounded maintenance lease expires on its own. */ }
  }

  // Everything stopped for a switch that then could not be recorded: this release starts its own components again.
  async function resume() {
    await boot();
    publish();
    if (readRemote(location).enabled) tsLocked(() => ensureTailscaled('boot')).catch(() => {});
    engine.boot();
  }

  // Stops all three components for a switch (§I1.22 obligation 3); returns whether the hub was running before.
  async function stopForSwitch() {
    // The hub gates the candidate only when it ran before the switch: one that already failed here (a port or the
    // default Cell taken) would roll back every update, and keeps its failure instead.
    const hubRan = !hub.reason && hub.phase === 'running' && !!hub.task && !hub.task.exited;
    await stop();
    await stopTailscaled();
    ts.phase = 'stopped';
    await engine.stop();
    return hubRan;
  }

  async function updateChannel() {
    const publicChannel = readChannel();
    const dev = readDevChannel(bootstrapDir, publicChannel);
    if (!dev || !engineServing()) return publicChannel;
    let cookie;
    try {
      const login = await stationRequest(origin, '/api/web-auth', { password: process.env.PF_STATION_PASSWORD });
      cookie = login.headers['set-cookie']?.[0]?.split(';', 1)[0];
      if (login.status !== 200 || login.data?.ok !== true || !/^pi_web_session=[a-zA-Z0-9_-]{43}$/.test(cookie ?? '')) return publicChannel;
      const answer = await stationRequest(origin, '/api/host/dev-channel-eligibility', undefined, cookie, 'GET', 12_500);
      return answer.status === 200 && answer.data?.eligible === true ? dev : publicChannel;
    } catch { return publicChannel; }
    finally {
      if (/^pi_web_session=[a-zA-Z0-9_-]{43}$/.test(cookie ?? '')) {
        await stationRequest(origin, '/api/web-auth', undefined, cookie, 'DELETE').catch(() => {});
      }
    }
  }

  let checkingUpdate;
  async function checkUpdate() {
    const channel = await updateChannel();
    if (!channel.development) return check(self, { channel, deadline: performance.now() + 10_000 });
    try {
      const offer = await check(self, { channel, deadline: performance.now() + 8_000 });
      if (newer(offer.latest, offer.current)) return offer;
    } catch (error) {
      if (!(error instanceof Failure) || error.message !== 'channel-unavailable') throw error;
    }
    return check(self, { deadline: performance.now() + 10_000 });
  }

  async function upgrade(requested) {
    if (recovering) return result('recovery-required', 'restart-required');
    if (!engineServing()) return result('unchanged', 'components-not-ready');
    if (!newer(requested, self.version)) return result('unchanged', 'version-not-newer');
    if (mine) return result('unchanged', 'transition-pending');
    const q = {};
    let restartStarted = false;
    let journal;
    try {
      const publicChannel = readChannel();
      const useDev = developmentVersion(requested) && !!readDevChannel(bootstrapDir, publicChannel);
      const channel = useDev ? await updateChannel() : publicChannel;
      if (useDev && !channel.development) return result('unchanged', 'channel-version-changed');
      const info = await updateManifest(channel, self);
      if (info.version !== requested) return result('unchanged', 'channel-version-changed');
      if (self.baseLevel !== undefined && info.requiredBase > self.baseLevel) return result('unchanged', 'base-required');
      const candidate = await stage(location, channel, info, info.downloadOrigins, { exclude: new Set([self.id]) });
      if (halted()) throw new Failure('supervisor-stopping');
      if (channel.development) {
        const confirmed = await updateChannel();
        if (!confirmed.development || confirmed.keyId !== channel.keyId || confirmed.root !== channel.root ||
            JSON.stringify(confirmed.origins) !== JSON.stringify(channel.origins)) return result('unchanged', 'channel-version-changed');
      }
      await quiesce(q);
      restartStarted = true;
      const hubRan = await stopForSwitch();
      // The current pf snapshots the stopped hub's store; the candidate's pf migrates it when it starts.
      journal = await snapshotForUpgrade(location, self, candidate);
      const t = await requestTransition(location, { kind: 'upgrade', from: self, to: candidate,
        payload: { hubRan, snapshot: journal?.snapshot ?? null } });
      requestSwitch(t);
      return { status: 'switching', version: self.version, transition: t.id, to: ref(candidate) };
    } catch (error) {
      const reason = reasonOf(error, 'upgrade-operation-failed');
      if (stopping) {
        recovering = true;
        return result('recovery-required', reason);
      }
      if (restartStarted) {
        // Nothing switched: drop a snapshot taken for it and start this release again.
        try {
          if (journal) await rollbackHub(location, self).catch(() => diagnostic('aihub-restore-required'));
          await resume();
          return result('rolled-back', reason);
        } catch {
          recovering = true;
          return result('recovery-required', 'rollback-unavailable');
        }
      }
      const released = await releaseLease(q);
      // An engine drain is intentionally sticky. An ambiguous/busy drain can't justify interrupting active work just
      // to clear the latch. Retrying after jobs settle can complete the upgrade; restart also clears it.
      return result(q.drainAttempted || !released ? 'recovery-required' : 'unchanged', reason, detailOf(error));
    }
  }

  // §I1.18.3 online: the switch back to selection.previous, by the same quiescing as an upgrade. The target runs
  // revertHub before it serves: it keeps a store its pf accepts, else restores the hub snapshot of the upgrade that
  // brought this release (CONTRACT 附录 C1). Without that snapshot the target's pf is asked here, once everything is
  // stopped (the hub holds the store while it runs): a store it does not accept refuses the revert (revert-no-snapshot)
  // and this release starts its components again.
  async function revert(expectCurrent, to) {
    const refused = (reason, detail) => ({ status: 'refused', mode: 'online', reason, ...(detail && { detail }), current: ref(self) });
    if (recovering) return refused('restart-required');
    if (mine) return refused('revert-busy');
    if (expectCurrent !== self.id) return refused('revert-expect-mismatch');
    let selection;
    try { selection = readSelection(location); } catch { return refused('selection-invalid'); }
    if (!selection.previous) return refused('revert-no-previous');
    if (selection.current.id !== self.id || selection.previous.id !== to) return refused('revert-target-invalid');
    if (!engineServing()) return refused('components-not-ready');
    const hubStore = readHubState(location).enabled && existsSync(hubFiles.db);
    const snapshot = hubStore ? await upgradeSnapshot(location, selection.previous, self) : null;
    const q = {};
    let restartStarted = false;
    let refusal;
    let detail;
    try {
      await quiesce(q);
      restartStarted = true;
      const hubRan = await stopForSwitch();
      if (hubStore && !snapshot && await storeVerdict(location, selection.previous) !== 'accepts') refusal = 'revert-no-snapshot';
      else {
        const t = await requestTransition(location, { kind: 'revert', from: self, to: selection.previous,
          payload: { hubRan, snapshot: snapshot ?? null } });
        requestSwitch(t);
        return { status: 'switching', mode: 'online', transition: t.id, current: ref(self) };
      }
    } catch (error) {
      refusal = reasonOf(error, 'revert-operation-failed');
      detail = detailOf(error);
    }
    // Nothing switched: once the components were stopped this release starts them again.
    if (restartStarted && !stopping) {
      try { await resume(); } catch { recovering = true; }
    } else await releaseLease(q);
    return refused(refusal, detail);
  }

  // `fresh`: measure again now (after a restore, delete or purge changed what there is).
  function measureUsage(fresh = false) {
    if (measuring) {
      remeasure ||= fresh;
      return;
    }
    if (!fresh && usage && Date.now() - Date.parse(usage.measuredAt) < 600_000) return;
    const dirs = [hubFiles.data, hubFiles.snapshots, hubFiles.quarantine].filter(dir => existsSync(dir));
    if (!dirs.length) {
      if (fresh) usage = undefined;
      return;
    }
    // One du counts a file hard-linked into a snapshot or a quarantined store once, under the first directory that
    // holds it (data, snapshots, quarantine): quarantineBytes is what a purge of every entry frees.
    measuring = run('du', ['-s', '-B1', '--', ...dirs], { timeout: 120_000, maxBuffer: 65_536 }).then(({ stdout }) => {
      const sizes = new Map(stdout.trim().split('\n').map(line => {
        const tab = line.indexOf('\t');
        return [line.slice(tab + 1), Number(line.slice(0, tab))];
      }));
      usage = { dataBytes: sizes.get(hubFiles.data) ?? 0, snapshotBytes: sizes.get(hubFiles.snapshots) ?? 0,
        quarantineBytes: sizes.get(hubFiles.quarantine) ?? 0, measuredAt: new Date().toISOString() };
    }).catch(() => {}).finally(() => {
      measuring = undefined;
      if (remeasure) {
        remeasure = false;
        measureUsage(true);
      }
    });
  }

  async function hubStatus() {
    const state = readHubState(location);
    let phase;
    if (!state.enabled) phase = state.identity ? 'stopped' : 'disabled';
    else if (hub.reason) phase = 'failed';
    else if (hub.phase === 'running' && hub.task && !hub.task.exited) phase = 'running';
    else phase = 'starting';
    measureUsage();
    const { identity } = state;
    const quarantine = await listQuarantine(location);
    return { enabled: state.enabled, state: phase, ...(phase === 'failed' && { reason: hub.reason }),
      ...(phase === 'starting' && hub.checking && { checking: true }), ...(hub.notice && { notice: hub.notice }),
      ...(identity && { admin: { userId: identity.userId, displayName: identity.displayName,
        ...(identity.login && { login: identity.login }) } }),
      address: hubAddress, ...(usage && { usage }), snapshots: await listSnapshots(location),
      ...(quarantine.length && { quarantine }), ...(phase === 'failed' && { log: await logTail(hubFiles.log) }) };
  }

  async function saveEnabled(enabled) {
    const { identity } = readHubState(location);
    await writeHubFile(hubFiles.state, { enabled, ...(identity && { identity }) });
  }

  // The default Cell's work: a stop under its pending or running jobs is refused. No station, no work.
  async function defaultCellWork() {
    // No engine serving (no station, or one degraded), no work.
    if (!engineServing()) return { running: 0, pending: 0 };
    let cell;
    try {
      const answer = await engineRequest((await engineIdentity(location, station.task)).socket, '/status');
      cell = answer.status === 200 && Array.isArray(answer.data?.cells) ? answer.data.cells.find(item => item?.profile === 'default') : undefined;
    } catch { /* Unconfirmed below. */ }
    if (!Number.isSafeInteger(cell?.running) || !Number.isSafeInteger(cell?.pending)) throw new Failure('daemon-idle-unconfirmed');
    return { running: cell.running, pending: cell.pending };
  }

  // Starts the enabled hub and binds its key; a failure answers.
  async function startNow() {
    await ensureHub('start');
    if (engineServing()) await bindKey('start');
    if (hub.reason) throw new Failure(hub.reason);
  }

  // After a restore or delete changed the data: the hub starts again when it is enabled. A failure from here on leaves
  // the hub failed with its reason in the status, and the answer stays the action's (it happened; its aside counts).
  async function startAfter() {
    if (!readHubState(location).enabled) return;
    try { await startNow(); } catch (error) {
      if (error?.message === 'supervisor-stopping') throw error;
      if (!hub.reason) Object.assign(hub, { phase: 'failed', reason: reasonOf(error, 'aihub-start-failed') });
    }
  }

  async function hubStart() {
    if (recovering) throw new Failure('restart-required');
    if (!readHubState(location).enabled) await saveEnabled(true);
    // The owner's start counts the 401 reissues afresh.
    probe.reissues = [];
    hub.notice = undefined;
    await startNow();
    return hubStatus();
  }

  async function hubStop() {
    if (recovering) throw new Failure('restart-required');
    const work = await defaultCellWork();
    if (work.running || work.pending) throw new Failure('aihub-busy', work);
    await stopHub();
    hub.phase = 'stopped';
    hub.reason = undefined;
    hub.notice = undefined;
    await saveEnabled(false);
    return hubStatus();
  }

  // 设置 › AIHub's restore (and the documented manual one): the store goes to quarantine/<UTC>-before-<name> (unique),
  // the snapshot comes back, and an enabled hub starts on it (migrating it first when it is older than this release).
  // A restore pf refused before it moved anything (a snapshot from a newer pf, a broken one, no room) leaves the hub
  // as it was and answers why; only one that stopped half way holds the hub (aihub-restore-required). The answer
  // carries the aside.
  async function hubRestore(name) {
    if (recovering) throw new Failure('restart-required');
    if (!snapshotPattern.test(name) || !existsSync(join(hubFiles.snapshots, name, 'manifest.json'))) {
      throw new Failure('aihub-snapshot-invalid');
    }
    const work = await defaultCellWork();
    if (work.running || work.pending) throw new Failure('aihub-busy', work);
    if (!await restoreFits(location, name)) throw new Failure('aihub-snapshot-space');
    const before = { phase: hub.phase, reason: hub.reason, ran: hubRunning() };
    await stopHub();
    const pf = releasePf(location, self);
    let aside;
    try {
      // An earlier restore its journal still names is finished first: this one starts from a whole store.
      await resumeRestore(location, self);
      aside = await restoreSnapshot(location, pf, pfEnv(location, pf), name, `${utcStamp()}-before-${name}`);
    } catch (error) {
      if (error?.untouched) {
        if (before.ran) {
          await ensureHub('lenient');
          if (engineServing()) await bindKey('restart');
        } else Object.assign(hub, { phase: before.phase, reason: before.reason });
        throw error;
      }
      hub.phase = 'failed';
      hub.reason = 'aihub-restore-required';
      throw error;
    }
    // A chosen snapshot supersedes an interrupted switch's.
    await rm(hubFiles.journal, { force: true });
    hub.phase = 'stopped';
    hub.reason = undefined;
    hub.notice = undefined;
    measureUsage(true);
    await startAfter();
    return { ...await hubStatus(), aside };
  }

  // 设置 › AIHub's delete (OD-AR D-1, D-2): refused while the default Cell has work; the hub stopped, everything the
  // store is moved into quarantine/<UTC>-deleted (deleteHub), an empty store initialized for the same administrator
  // (`pf aihub init --user-id`, the key into .issue/), and the hub started again only when it was enabled. Nothing to
  // move answers the status as it is. The answer carries the quarantine entry's name. A rename that fails part way
  // holds the hub with aihub-delete-unfinished; the next start finishes the delete first (ensureHub).
  // Reach: the control socket is stage 1's, same UID, so a step agent can reach `aihub delete` as it reaches upgrade,
  // stop and restore; it is refused while the default Cell has work and the data stays in quarantine, recoverable —
  // recorded as a risk only (owner 11-10: soft avoidance, no hard isolation; launcher/README.md).
  async function hubDelete() {
    if (recovering) throw new Failure('restart-required');
    const work = await defaultCellWork();
    if (work.running || work.pending) throw new Failure('aihub-busy', work);
    const { enabled, identity } = readHubState(location);
    await stopHub();
    let aside;
    try { aside = await deleteHub(location); }
    catch {
      // Part of the store may sit in quarantine/<name>.partial already: no hub starts until the delete is finished.
      Object.assign(hub, { phase: 'failed', reason: 'aihub-delete-unfinished' });
      diagnostic('aihub-delete-unfinished');
      throw new Failure('aihub-delete-unfinished');
    }
    hub.phase = 'stopped';
    hub.reason = undefined;
    hub.notice = undefined;
    measureUsage(true);
    if (!aside) {
      if (enabled) await startNow();
      return hubStatus();
    }
    diagnostic('aihub-deleted');
    if (identity) {
      const pf = releasePf(location, self);
      try { await issueIdentity(location, pf, pfEnv(location, pf), identity.userId); }
      catch (error) {
        // The data is in quarantine either way; the next start initializes the store again.
        Object.assign(hub, { phase: 'failed', reason: reasonOf(error, 'aihub-identity-failed') });
        return { ...await hubStatus(), aside };
      }
    }
    await startAfter();
    return { ...await hubStatus(), aside };
  }

  // 设置 › AIHub's purge (OD-AR D-4): the named quarantine entries renamed into trash/, answered, then removed in the
  // background. Irreversible.
  // Reach: the control socket is stage 1's, same UID, so a step agent can reach `aihub purge` as it reaches upgrade,
  // stop and restore; nothing gates it and it cannot be undone — recorded as a risk only (owner 11-10: soft avoidance,
  // no hard isolation; launcher/README.md).
  async function hubPurge(names) {
    if (recovering) throw new Failure('restart-required');
    await purgeQuarantine(location, names);
    diagnostic('aihub-purged');
    sweep();
    measureUsage(true);
    return hubStatus();
  }

  // SIGTERM, then SIGKILL after 10 s.
  async function stopTailscaled() {
    clearTimeout(ts.timer);
    ts.timer = undefined;
    const task = ts.task;
    ts.task = undefined;
    if (!task || task.exited) return;
    task.proc.kill('SIGTERM');
    const kill = setTimeout(() => task.proc.kill('SIGKILL'), tsStopMs);
    await task.done;
    clearTimeout(kill);
  }

  function failTailscaled(code) {
    ts.reason = code;
    diagnostic(code);
    if (tsRetryable.has(code)) scheduleTailscaleRestart();
  }

  function watchTailscaled(task) {
    void task.done.then(() => {
      if (ts.task !== task || halted()) return;
      ts.task = undefined;
      ts.phase = 'stopped';
      diagnostic('tailscale-exited');
      // Backoff as the hub's: 5 s, doubling to 60 s, reset after 60 s of running.
      if (performance.now() - ts.startedAt >= 60_000) ts.backoff = 5000;
      failTailscaled('tailscale-start-failed');
    });
  }

  function scheduleTailscaleRestart() {
    if (halted() || ts.timer) return;
    const wait = ts.backoff;
    ts.backoff = Math.min(ts.backoff * 2, 60_000);
    ts.timer = setTimeout(() => {
      ts.timer = undefined;
      if (halted() || ts.task) return;
      if (tsOperation) return scheduleTailscaleRestart();
      tsLocked(() => ensureTailscaled('restart')).catch(() => {});
    }, wait);
  }

  function tsLocked(action) {
    const running = tsOperation = action().finally(() => { if (tsOperation === running) tsOperation = undefined; });
    return running;
  }

  // Starts release and waits until its socket answers with a BackendState other than NoState (settled: one of
  // tsSettled). Throws the failure's code with the process stopped.
  async function runTailscaled(release, settled) {
    clearTimeout(ts.timer);
    ts.timer = undefined;
    ts.version = release.version;
    ts.phase = 'starting';
    ts.reason = undefined;
    try {
      if (halted()) throw new Failure('supervisor-stopping');
      const task = ts.task = await spawnTailscaled(location, release);
      if (halted()) throw new Failure('supervisor-stopping');
      try {
        await untilReady(async () => {
          const state = await backendState(location, release);
          return settled ? tsSettled.has(state) : !!state && state !== 'NoState';
        }, () => !task.exited && !halted(), performance.now() + tsReadyMs);
      } catch { throw new Failure(halted() ? 'supervisor-stopping' : task.exited ? 'tailscale-start-failed' : 'tailscale-not-ready'); }
      ts.phase = 'running';
      ts.startedAt = performance.now();
      watchTailscaled(task);
    } catch (error) {
      await stopTailscaled();
      ts.phase = 'stopped';
      throw error instanceof Failure ? error : new Failure('tailscale-start-failed');
    }
  }

  // mode: boot (the launcher's own start), start (the command: a failure answers it) or restart (a backoff retry).
  async function ensureTailscaled(mode) {
    if (!readRemote(location).enabled || ts.task && !ts.task.exited) return;
    const release = tailscaleRelease(location);
    if (!release) {
      diagnostic('tailscale-not-installed');
      if (mode === 'start') throw new Failure('tailscale-not-installed');
      return;
    }
    try { await runTailscaled(release, false); }
    catch (error) {
      if (error.message !== 'supervisor-stopping') failTailscaled(error.message);
      if (mode === 'start' || error.message === 'supervisor-stopping') throw error;
    }
  }

  // Answers at once from what this launcher knows: never Tailscale's own state, which the station reads itself.
  async function tailscaleStatus() {
    const remote = readRemote(location);
    const installed = tailscaleRelease(location);
    const alive = !!ts.task && !ts.task.exited;
    let state;
    if (!installed && !alive) state = 'not-installed';
    else if (!remote.enabled) state = existsSync(join(tsFiles.state, 'tailscaled.state')) ? 'stopped' : 'disabled';
    else if (ts.reason) state = 'failed';
    else if (ts.phase === 'running' && alive) state = 'running';
    else state = 'starting';
    const version = alive || state === 'failed' ? ts.version : installed?.version;
    return { enabled: remote.enabled, state, ...(remote.hostname && { hostname: remote.hostname }), ...(version && { version }),
      ...(state === 'failed' && { reason: ts.reason, log: await logTail(tsFiles.log) }) };
  }

  async function saveRemote(remote) {
    await tailscaleDirs(tsFiles);
    await writeHubFile(tsFiles.remote, remote);
  }

  async function tailscaleStart(hostname) {
    if (hostname !== undefined && !tsHostnamePattern.test(hostname)) throw new Failure('tailscale-hostname-invalid');
    if (!tailscaleRelease(location)) throw new Failure('tailscale-not-installed');
    const remote = readRemote(location);
    const next = { enabled: true, ...((hostname ?? remote.hostname) && { hostname: hostname ?? remote.hostname }) };
    if (!remote.enabled || next.hostname !== remote.hostname) await saveRemote(next);
    await ensureTailscaled('start');
    return tailscaleStatus();
  }

  // Off (D4): the process stops, its state (the login among it) stays.
  async function tailscaleStop() {
    await saveRemote({ ...readRemote(location), enabled: false });
    await stopTailscaled();
    ts.phase = 'stopped';
    ts.reason = undefined;
    return tailscaleStatus();
  }

  // After the installer made another version current: restart on it. A new version that does not settle within
  // tsReadyMs is stopped, current names the previous version again, and the previous version runs on
  // (tailscale-update-failed). Off, nothing runs and nothing changes.
  async function tailscaleRestart() {
    if (!readRemote(location).enabled) return tailscaleStatus();
    const release = tailscaleRelease(location);
    if (!release) throw new Failure('tailscale-not-installed');
    const previous = ts.version && ts.version !== release.version ? tailscaleRelease(location, ts.version) : undefined;
    await stopTailscaled();
    try {
      await runTailscaled(release, !!previous);
      return tailscaleStatus();
    } catch (error) {
      if (error.message === 'supervisor-stopping') throw error;
      if (!previous) {
        failTailscaled(error.message);
        throw error;
      }
      diagnostic(error.message);
    }
    await writeAtomic(tsFiles.current, `${previous.version}\n`);
    diagnostic('tailscale-update-rolled-back');
    try { await runTailscaled(previous, false); }
    catch (error) {
      if (error.message === 'supervisor-stopping') throw error;
      failTailscaled(error.message);
    }
    throw new Failure('tailscale-update-failed');
  }

  function launcherStatus() {
    const { state, reason, failures, retryMs } = stationRun;
    return { abi: 1, release: ref(self), mode: self.mode, foster: self.foster,
      transition: mine ? { id: mine.id, kind: mine.kind, phase: mine.phase } : null,
      ...(switching && { switching: switching.id }),
      station: state === 'failed' ? { state, reason, failures, retryMs } : state === 'degraded' ? { state, reason } : { state } };
  }

  async function dispatch(input) {
    if (switching) throw new Failure('switching');
    if (input.command === 'check-update') {
      // Same-UID callers can read the offer, but do not receive the local login or AIHub credential.
      checkingUpdate ??= checkUpdate().finally(() => { checkingUpdate = undefined; });
      return checkingUpdate;
    }
    if (input.command === 'upgrade' && versionParts(input.version)) {
      if (operation) return result('unchanged', 'operation-in-progress');
      operation = upgrade(input.version).finally(finishOperation);
      return operation;
    }
    if (input.command === 'revert' && typeof input.expectCurrent === 'string' && typeof input.to === 'string') {
      if (operation) return { status: 'refused', mode: 'online', reason: 'operation-in-progress', current: ref(self) };
      operation = revert(input.expectCurrent, input.to).finally(finishOperation);
      return operation;
    }
    if (input.command === 'launcher' && input.action === 'status') return launcherStatus();
    if (input.command === 'aihub' && input.action === 'status') return hubStatus();
    // The control socket is same-UID: a step agent reaches these as it reaches upgrade (delete and purge: hubDelete,
    // hubPurge say what bounds them; the host page's route needs the host login, which a step never holds).
    if (input.command === 'aihub' && ['start', 'stop', 'restore', 'delete', 'purge'].includes(input.action)) {
      if (input.action === 'restore' && typeof input.snapshot !== 'string') throw new Failure('invalid-command');
      if (input.action === 'purge' && !Array.isArray(input.names)) throw new Failure('invalid-command');
      if (operation) throw new Failure('operation-in-progress');
      const action = { start: hubStart, stop: hubStop, restore: () => hubRestore(input.snapshot), delete: hubDelete,
        purge: () => hubPurge(input.names) }[input.action];
      const running = operation = action().finally(finishOperation);
      if (input.action !== 'start') return running;
      // A start answers once the hub runs or failed; a long migration goes on behind aihub-not-ready.
      let timer;
      return Promise.race([running, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Failure('aihub-not-ready')), hubStartAnswerMs);
      })]).finally(() => clearTimeout(timer));
    }
    if (input.command === 'tailscale' && input.action === 'status') return tailscaleStatus();
    if (input.command === 'tailscale' && ['start', 'stop', 'restart'].includes(input.action)) {
      if (input.hostname !== undefined && (input.action !== 'start' || typeof input.hostname !== 'string')) {
        throw new Failure('invalid-command');
      }
      if (tsOperation) throw new Failure('operation-in-progress');
      const action = { start: () => tailscaleStart(input.hostname), stop: tailscaleStop, restart: tailscaleRestart }[input.action];
      return tsLocked(action);
    }
    if (input.command === 'containers') return engine.dispatch(input);
    throw new Failure('invalid-command');
  }

  // COMMITTED <id> (§I1.9), or a start that finds its switch committed: the hub keeps the switch's snapshot, the
  // journal and the transition go.
  async function committed(id) {
    if (!mine || mine.id !== id) return;
    try {
      const journal = readJournal(location);
      if (journal?.pending.id === self.id) await commitHub(location, journal);
      await settleTransition(location, id, self);
      diagnostic('switch-committed');
      mine = null;
    } catch { diagnostic('switch-commit-cleanup-failed'); }
  }
  health.onCommitted(id => void committed(id));

  // ---- Start sequence (M-design §4.5) ----
  await adoptLegacyHome().catch(() => diagnostic('legacy-home-failed'));
  await prepareDirs();
  await mkdir(hubFiles.root, { mode: 0o700, recursive: true });
  for (const name of await readdir(hubFiles.root)) {
    if (name.startsWith('.tmp-')) await rm(join(hubFiles.root, name), { force: true }).catch(() => {});
  }
  // Before any other hub step: a delete a kill interrupted is finished, what a purge left in trash/ is removed. One that
  // cannot be is tried again by every hub start, which holds the hub with aihub-delete-unfinished meanwhile.
  try { await settleQuarantine(location, () => sweep()); }
  catch { diagnostic('aihub-delete-unfinished'); }
  let hubMode = 'lenient';
  if (role.candidate) {
    // A candidate (upgrade or seed: trial; revert; fallback). Its hub is part of its health only when it ran before.
    hubMode = mine.payload?.hubRan && self.mode !== 'fallback' ? 'strict' : 'lenient';
    if (self.mode === 'revert' || self.mode === 'fallback') {
      try { await revertHub(location, self, mine.from, mine.payload?.snapshot); }
      catch (error) {
        const code = reasonOf(error, 'aihub-restore-required');
        if (self.mode === 'revert') return leave(1, code);
        // A fallback runs anyway (the release it left crash-looped): the hub stays held.
        diagnostic(code);
        void health.reason('aihub-restore-required');
      }
    }
  } else if (role.rollback) {
    // The old release restores what the failed candidate touched (M-design §0.4), with its own pf.
    try { await rollbackHub(location, self); }
    catch {
      diagnostic('aihub-restore-required');
      void health.reason('aihub-restore-required');
    }
    try { await settleTransition(location, mine.id, self); mine = null; }
    catch { diagnostic('switch-rollback-cleanup-failed'); }
  } else if (role.committed) {
    await committed(mine.id);
  } else {
    try { await repairHub(location, self); }
    catch { diagnostic('aihub-repair-failed'); }
  }
  if (stopping) return;
  // Stage 0 offers its seed (§I1.16.2): taken here, before anything starts, or declined until the next start.
  if (self.seed && self.mode === 'normal' && !mine) {
    let refused = await seedRefusal(location, self, self.seed);
    let journal;
    if (!refused) {
      try { journal = await snapshotForUpgrade(location, self, self.seed); }
      catch (error) { refused = reasonOf(error, 'aihub-snapshot-failed'); }
    }
    if (!refused) {
      try {
        const t = await requestTransition(location, { kind: 'seed', from: self, to: self.seed,
          payload: { hubRan: readHubState(location).enabled, snapshot: journal?.snapshot ?? null } });
        diagnostic('seed-accepted');
        switching = t;
        return leave(75);
      } catch (error) {
        refused = reasonOf(error, 'state-write-failed');
        await rollbackHub(location, self).catch(() => diagnostic('aihub-restore-required'));
      }
    }
    diagnostic(`seed-declined-${refused}`);
  }
  for (const name of await readdir(tsFiles.root).catch(() => [])) {
    if (name.startsWith('.tmp-')) await rm(join(tsFiles.root, name), { force: true }).catch(() => {});
  }
  // tailscaled starts beside the station, never in its way.
  if (readRemote(location).enabled) tsLocked(() => ensureTailscaled('boot')).catch(() => {});
  engine.boot();
  // 30141 is the container ingress: Kiri publishes it on host loopback, the Linux install on loopback or to its
  // HTTPS front. Only the stable relay needs this container interface.
  await listen(frontend.proxy, ingressPort, '0.0.0.0');
  control = controlServer(dispatch, connections, () => { if (switching) void leave(75); });
  await rm(location.control, { force: true });
  if (stopping) return;
  // The first boot holds the operation lock as any other start: a hub restart waits for it, and a stop meanwhile
  // stops what it started.
  let failed;
  operation = (async () => {
    try {
      if (!station) await boot(hubMode);
      publish();
    } catch (error) {
      if (stopping) return;
      // A candidate that cannot serve fails its trial; a committed release keeps trying.
      if (role.candidate) failed = reasonOf(error, 'component-health-failed');
      else {
        process.stderr.write('Workstation components are unavailable. See the station log.\n');
        scheduleRestart(station?.reason ?? 'component-health-failed');
      }
    }
  })().finally(finishOperation);
  await operation;
  if (failed) return leave(1, failed);
  if (!stopping) await listen(control, location.control);
}

async function main() {
  // Set here, not taken from stage 0 (older images give 077): what the host's processes make is readable by others;
  // private files are created with explicit modes (boot/CONTRACT.md 附录 G).
  process.umask(0o022);
  if (!underStage0(self)) {
    process.stderr.write('stage0-required\n');
    process.exitCode = 2;
    return;
  }
  try { await supervise(); }
  catch (error) {
    const code = reasonOf(error, 'stage1-internal');
    diagnostic(code);
    await health.fail(code);
    process.exit(1);
  }
}

await main();
