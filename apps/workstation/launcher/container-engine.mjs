// Kiri, the container engine (polyforge#286 dev.31, Settings › 开发环境 › 容器引擎): the fifth supervised component,
// beside the built-in AIHub, tailscaled and the station. The station installs it on demand into
// <state>/containers/bin/<version>/ (kiri, kiri-init, docker, docker-buildx; service/container-engine-install.ts) and
// names the one to run in <state>/containers/current; this launcher alone writes <state>/containers/engine.json
// ({enabled}, the switch, kept across restarts). Kiri runs as root, so this launcher never spawns it: it asks the
// image's engine gate (kiri/engine-gate.mjs, root, started by enter-station.sh in a privileged container) over
// /run/polyforge/engine.sock to run that version, and the gate's connection is the process — its end stops the
// engine, the engine's exit ends it. The engine is ready once its Docker socket /run/kiri/docker.sock answers
// `GET /_ping` (as this user: the socket's group is the station user's). Start, stop, crash restarts with backoff and
// the stop with every Bundle switch follow tailscaled's rules (launcher/tailscale.mjs); its output goes to
// <state>/containers/engine.log. The control socket's `{command:'containers', action:'status'|'start'|'stop'|'restart'}`
// is the station's (service/host-containers.ts); a step agent of the station user could reach the control socket too,
// as it can the gate (engine-gate.mjs says what the gate runs). No gate: an image before dev.31 (no engine-gate.mjs,
// `image-outdated`) or a container that is not privileged (`not-privileged`); the switch then stays as it is and
// nothing runs.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { bootstrapDir, diagnostic, Failure, readJson, writeJson } from './common.mjs';
import { untilReady } from './components.mjs';
import { logTail } from './hub.mjs';
import { rotatingLog } from './tailscale.mjs';

/** The gate's request version (kiri/engine-gate.mjs versionPattern). */
export const engineVersionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const engineGateSocket = '/run/polyforge/engine.sock';
export const engineSocket = '/run/kiri/docker.sock';
/** A start: until the Docker socket answers (Kiri checks its image store first). */
export const engineReadyMs = 60_000;
/** A stop waits this long for the engine's exit; the gate kills it 140 s after its connection ended in any case. */
export const engineStopMs = 30_000;
export const engineLogLimit = 10 * 1024 * 1024;
const pingMs = 2000;
/** A crash or a start that did not come up is retried with backoff; the rest need the station or a new image. */
export const engineRetryable = new Set(['engine-start-failed', 'engine-not-ready', 'engine-exited', 'engine-busy',
  'engine-gate-unavailable']);
const gateErrors = new Set(['engine-busy', 'engine-not-installed', 'engine-data-invalid', 'engine-start-failed']);

export function enginePaths(state) {
  const root = join(state, 'containers');
  return { root, bin: join(root, 'bin'), current: join(root, 'current'), switch: join(root, 'engine.json'),
    log: join(root, 'engine.log') };
}

/** engine.json: {enabled}. Absent or invalid, the engine is off. */
export function readSwitch(paths) {
  let value;
  try { value = readJson(paths.switch); } catch { value = null; }
  if (value === undefined) return { enabled: false };
  if (typeof value?.enabled !== 'boolean') {
    diagnostic('engine-switch-invalid');
    return { enabled: false };
  }
  return { enabled: value.enabled };
}

/** The version `current` names, when its kiri and kiri-init are executable regular files. */
export function installedEngine(paths) {
  let version;
  try { version = readFileSync(paths.current, 'utf8').trim(); } catch { return; }
  if (!engineVersionPattern.test(version)) return;
  for (const name of ['kiri', 'kiri-init']) {
    let info;
    try { info = lstatSync(join(paths.bin, version, name)); } catch { return; }
    if (!info.isFile() || !(info.mode & 0o100)) return;
  }
  return version;
}

/** Whether this container can run the engine: the gate listens (ok), or why not. */
export function engineSupport(gateSocket, gateProgram) {
  try { if (lstatSync(gateSocket).isSocket()) return 'ok'; } catch { /* no gate */ }
  try { lstatSync(gateProgram); } catch { return 'image-outdated'; }
  return 'not-privileged';
}

/** `GET /_ping` on the Docker socket: true when it answers OK. */
export function ping(socket) {
  return new Promise(resolve => {
    const req = request({ socketPath: socket, path: '/_ping', agent: false, timeout: pingMs }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => { if (body.length < 64) body += chunk; })
        .once('end', () => resolve(res.statusCode === 200 && body === 'OK'));
    });
    req.once('timeout', () => req.destroy());
    req.once('error', () => resolve(false));
    req.end();
  });
}

/**
 * One run through the gate: resolves to the task ({exited, done, exit, stop()}) once the gate reports the engine
 * started, else throws the gate's code. Output lines go to `log`.
 */
export function gateRun(gateSocket, version, log) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(gateSocket);
    const task = { exited: false, exit: undefined, pid: undefined };
    let started = false;
    let rest = '';
    let failure;
    task.done = new Promise(done => socket.once('close', () => {
      task.exited = true;
      done();
      if (!started) reject(new Failure(failure ?? 'engine-gate-unavailable'));
    }));
    task.stop = () => { if (!socket.destroyed) socket.end(); return task.done; };
    socket.on('error', () => {});
    socket.once('connect', () => socket.write(`${JSON.stringify({ run: version })}\n`));
    socket.setEncoding('utf8').on('data', chunk => {
      rest += chunk;
      for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
        let line;
        try { line = JSON.parse(rest.slice(0, end)); } catch { line = undefined; }
        rest = rest.slice(end + 1);
        if (typeof line?.out === 'string') log.write(Buffer.from(line.out));
        else if (Number.isSafeInteger(line?.started) && !started) {
          started = true;
          task.pid = line.started;
          resolve(task);
        } else if (line?.exit && typeof line.exit === 'object') task.exit = line.exit;
        else if (typeof line?.error === 'string') failure = gateErrors.has(line.error) ? line.error : 'engine-start-failed';
      }
      if (rest.length > 1024 * 1024) socket.destroy();
    });
  });
}

/**
 * The component inside stage 1: `halted()` is supervise.mjs's (stopping, or a switch recorded). boot() starts it
 * beside the station when its switch is on; stop() ends it for a switch or a stop; dispatch() answers the control
 * socket's `containers` commands; status() answers at once from what this launcher knows.
 */
export function containerEngine(location, { halted, gateSocket = engineGateSocket, dockerSocket = engineSocket,
  gateProgram = join(bootstrapDir, 'engine-gate.mjs'), readyMs = engineReadyMs, stopMs = engineStopMs } = {}) {
  const paths = enginePaths(location.state);
  // The run, the version it runs (or last tried), phase starting|running|stopped, a failure's code.
  const eng = { task: undefined, version: undefined, phase: 'stopped', reason: undefined, timer: undefined, backoff: 5000,
    startedAt: 0 };
  // The one start|stop|restart (or backoff retry) under way; status never waits for it.
  let operation;
  const alive = () => !!eng.task && !eng.task.exited;

  function locked(action) {
    const running = operation = action().finally(() => { if (operation === running) operation = undefined; });
    return running;
  }

  async function dirs() {
    await mkdir(paths.root, { mode: 0o700, recursive: true });
    await chmod(paths.root, 0o700);
  }

  async function stopRun() {
    clearTimeout(eng.timer);
    eng.timer = undefined;
    const task = eng.task;
    eng.task = undefined;
    if (!task || task.exited) return;
    let timer;
    const waited = await Promise.race([task.stop().then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), stopMs); })]);
    clearTimeout(timer);
    // The gate goes on: SIGKILL of the engine's group 140 s after the end. A start meanwhile answers engine-busy.
    if (!waited) diagnostic('engine-stop-slow');
  }

  function fail(code) {
    eng.reason = code;
    diagnostic(code);
    if (engineRetryable.has(code)) scheduleRestart();
  }

  function watch(task) {
    void task.done.then(() => {
      if (eng.task !== task || halted()) return;
      eng.task = undefined;
      eng.phase = 'stopped';
      diagnostic('engine-exited');
      if (performance.now() - eng.startedAt >= 60_000) eng.backoff = 5000;
      fail('engine-exited');
    });
  }

  function scheduleRestart() {
    if (halted() || eng.timer) return;
    const wait = eng.backoff;
    eng.backoff = Math.min(eng.backoff * 2, 60_000);
    eng.timer = setTimeout(() => {
      eng.timer = undefined;
      if (halted() || alive()) return;
      if (operation) return scheduleRestart();
      locked(() => ensure('restart')).catch(() => {});
    }, wait);
  }

  /** Starts `version` and waits until its Docker socket answers. Throws the failure's code with the run stopped. */
  async function run(version) {
    clearTimeout(eng.timer);
    eng.timer = undefined;
    eng.version = version;
    eng.phase = 'starting';
    eng.reason = undefined;
    let task;
    try {
      if (halted()) throw new Failure('supervisor-stopping');
      await dirs();
      const log = rotatingLog(paths.log, engineLogLimit);
      const note = text => log.write(Buffer.from(`${new Date().toISOString()} launcher: kiri ${version} ${text}\n`));
      note('starting');
      try { task = eng.task = await gateRun(gateSocket, version, log); }
      catch (error) {
        note(`did not start (${error.message})`);
        log.close();
        throw error;
      }
      void task.done.then(() => {
        note(`exited (${task.exit ? task.exit.signal ?? task.exit.code : 'gate closed'})`);
        log.close();
      });
      if (halted()) throw new Failure('supervisor-stopping');
      try { await untilReady(() => ping(dockerSocket), () => !task.exited && !halted(), performance.now() + readyMs); }
      catch { throw new Failure(halted() ? 'supervisor-stopping' : task.exited ? 'engine-start-failed' : 'engine-not-ready'); }
      eng.phase = 'running';
      eng.startedAt = performance.now();
      watch(task);
    } catch (error) {
      await stopRun();
      eng.phase = 'stopped';
      throw error instanceof Failure ? error : new Failure('engine-start-failed');
    }
  }

  // mode: boot (the launcher's own start), start (the command: a failure answers it) or restart (a backoff retry).
  async function ensure(mode) {
    if (!readSwitch(paths).enabled || alive()) return;
    const support = engineSupport(gateSocket, gateProgram);
    const version = installedEngine(paths);
    const refusal = support !== 'ok' ? `engine-${support}` : !version ? 'engine-not-installed' : undefined;
    if (refusal) {
      diagnostic(refusal);
      if (mode === 'start') throw new Failure(refusal);
      return;
    }
    try { await run(version); }
    catch (error) {
      if (error.message !== 'supervisor-stopping') fail(error.message);
      if (mode === 'start' || error.message === 'supervisor-stopping') throw error;
    }
  }

  async function status() {
    const { enabled } = readSwitch(paths);
    const support = engineSupport(gateSocket, gateProgram);
    const installed = installedEngine(paths);
    const running = alive();
    let state;
    if (support !== 'ok' && !running) state = 'unsupported';
    else if (!installed && !running) state = 'not-installed';
    else if (!enabled) state = 'disabled';
    else if (eng.reason) state = 'failed';
    else if (eng.phase === 'running' && running) state = 'running';
    else state = 'starting';
    const version = running || state === 'failed' ? eng.version : installed;
    return { enabled, state, ...(support !== 'ok' && { support }), ...(version && { version }),
      ...(state === 'failed' && { reason: eng.reason, log: await logTail(paths.log) }) };
  }

  async function save(enabled) {
    await dirs();
    await writeJson(paths.switch, { enabled });
  }

  async function start() {
    const support = engineSupport(gateSocket, gateProgram);
    if (support !== 'ok') throw new Failure(`engine-${support}`);
    if (!installedEngine(paths)) throw new Failure('engine-not-installed');
    if (!readSwitch(paths).enabled) await save(true);
    eng.reason = undefined;
    await ensure('start');
    return status();
  }

  // Off: the engine stops (its containers with it), its data stays on the volume.
  async function stopCommand() {
    await save(false);
    await stopRun();
    eng.phase = 'stopped';
    eng.reason = undefined;
    return status();
  }

  // After the station made another version current: the engine runs on it (when on). Off, nothing runs or changes.
  async function restart() {
    if (!readSwitch(paths).enabled) return status();
    await stopRun();
    eng.phase = 'stopped';
    eng.reason = undefined;
    await ensure('start');
    return status();
  }

  return {
    status,
    /** Starts the engine beside the station when its switch is on; never in the station's way. */
    boot() {
      for (const name of readdirSafe(paths.root)) {
        if (name.startsWith('.tmp-')) void rm(join(paths.root, name), { force: true }).catch(() => {});
      }
      if (readSwitch(paths).enabled) locked(() => ensure('boot')).catch(() => {});
    },
    /** Stops the engine for a switch or the launcher's stop, after an operation under way gives up. */
    async stop() {
      clearTimeout(eng.timer);
      eng.timer = undefined;
      await Promise.resolve(operation).catch(() => {});
      await stopRun();
      eng.phase = 'stopped';
    },
    dispatch(input) {
      if (input.action === 'status' && Object.keys(input).length === 2) return status();
      const action = { start, stop: stopCommand, restart }[input.action];
      if (!action || Object.keys(input).length !== 2) throw new Failure('invalid-command');
      if (operation) throw new Failure('operation-in-progress');
      return locked(action);
    },
  };
}

function readdirSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}
