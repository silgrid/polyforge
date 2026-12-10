// The host's own update watch (boot/CONTRACT.md 附录 H, launcher/README.md「后台预下载」): the supervisor checks the
// host's channels by itself, whether or not a page is open — once it runs (after its switch committed), then every
// UPDATE_PERIOD_MS, UPDATE_RETRY_MS after a check that failed (offline, a channel out of reach: no answer changes, no
// error shows). A newer release that fits this image is downloaded, verified and installed beside the running one, not
// switched to: <c>/staged.json names it, so stage 0 keeps it across restarts, and 「更新到 X」 goes straight to the
// switch (supervise.mjs upgrade, take). One staged release at most: a newer one replaces it and the older directory goes.
// The page's 「检查更新」, a changed channel and the timer are three triggers of the same check; 「更新到 X」 takes what
// it downloads, waiting for it when it is still downloading. One download at a time, at one speed (segfetch's), never
// beside a switch or a revert (both hold the supervisor's operation lock, `busy`, and stop it first); it starts only
// when the state volume has room for it; verifying and unpacking run at the lowest CPU and disk priority (stage-child.mjs).
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAnswer, effectiveOrigins, latest } from './channel.mjs';
import { diagnostic, Failure, newer, reasonOf, ref, release, writeJson } from './common.mjs';
import { readSelection, readTransition } from './transition.mjs';

const knob = (name, fallback) => Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback;
export const UPDATE_PERIOD_MS = knob('PF_LAUNCHER_TEST_UPDATE_PERIOD_MS', 6 * 60 * 60 * 1000);
export const UPDATE_RETRY_MS = knob('PF_LAUNCHER_TEST_UPDATE_RETRY_MS', 30 * 60 * 1000);

export const stagedPath = location => join(location.root, 'staged.json');
/** Room kept free on the state volume beyond what an install needs: the host's sessions and settings live there too. */
export const SPACE_MARGIN = 256 * 1024 * 1024;

/**
 * The command of one install: stage-child.mjs under `nice -n 19` and, where util-linux has it, `ionice -c 2 -n 7` (the
 * lowest best-effort disk priority; the idle class could starve the install for as long as the host is busy).
 */
export function stageCommand(node = process.execPath) {
  const ionice = spawnSync('ionice', ['-c', '2', '-n', '7', 'true'], { stdio: 'ignore' }).status === 0;
  return ['nice', '-n', '19', ...(ionice ? ['ionice', '-c', '2', '-n', '7'] : []), node, new URL('./stage-child.mjs', import.meta.url).pathname];
}

/** What an install of `info` may take on the state volume at most (every ZIP and its tree; reused components take less). */
export const spaceNeeded = info => info.components.reduce((sum, item) => sum + item.size + item.expanded, 0) + SPACE_MARGIN;

/** How long a stopped install may take to clean up before it is killed. */
const STOP_GRACE_MS = 10_000;
/** The install children running (one at most): `stop()` waits for them. */
const running = new Set();

/** Installs `info` in a low-priority child (stageCommand): the release {version, id}; a reason code fails it. */
function stageLow(location, channel, info, origins, exclude, signal) {
  if (signal.aborted) return Promise.reject(new Failure('update-replaced'));
  return new Promise((resolve, reject) => {
    const [command, ...args] = stageCommand();
    const env = { ...process.env };
    delete env.PF_STATION_PASSWORD;
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    const exited = new Promise(done => child.once('close', done));
    running.add(exited);
    void exited.then(() => running.delete(exited));
    const stop = () => {
      child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      void exited.then(() => clearTimeout(kill));
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.once('error', () => reject(new Failure('archive-download-failed')));
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(new Failure('update-replaced'));
      if (code === 0) {
        try {
          const installed = JSON.parse(out);
          if (release(installed) && installed.version === info.version) return resolve(installed);
        } catch { /* no answer: below */ }
      }
      const last = err.trim().split('\n').at(-1);
      reject(new Failure(/^[a-z][a-z0-9-]{0,63}$/.test(last ?? '') ? last : 'archive-download-failed'));
    });
    child.stdin.end(`${JSON.stringify({ location, root: channel.root, info, origins, exclude: [...exclude] })}\n`);
  });
}

/** <c>/staged.json, `{"version","id"}` exactly (the Go stage 0 reads the same shape), or undefined. */
export function readStaged(location) {
  try {
    const value = JSON.parse(readFileSync(stagedPath(location), 'utf8'));
    return release(value) && Object.keys(value).sort().join() === 'id,version' ? value : undefined;
  } catch { return; }
}

/**
 * The watch of the release `self`. `ready()`: whether it may check and install now (no switch of this release under
 * way, nothing stopping); `busy()`: whether another operation holds the release directory (an upgrade, a revert).
 */
export function updateWatch({ location, self, ready, busy }) {
  let answer;
  let checking;
  // {version, channel, info, origins, controller, promise, state: downloading|ready|failed, ref}
  let staging;
  // The release the state volume had no room for: {version, needBytes, availableBytes}.
  let space;
  let timer;
  let stopped = false;
  // What an earlier run of this release, or the release before it, staged: kept while it is still the newest.
  let earlier = readStaged(location);
  if (earlier && !newer(earlier.version, self.version)) {
    earlier = undefined;
    void rm(stagedPath(location), { force: true }).catch(() => {});
  }

  const view = () => ({ ...answer,
    ...(staging && staging.version === answer.latest && staging.state !== 'failed' && answer.upgradable && { staged: staging.state }),
    ...(space && space.version === answer.latest && answer.upgradable && { space: { needBytes: space.needBytes, availableBytes: space.availableBytes } }) });

  /** A release directory nothing else references goes: selection, transition and this release stay. */
  async function drop(old) {
    if (!old || old.id === self.id || old.id === staging?.ref?.id) return;
    try {
      const selection = readSelection(location);
      const t = readTransition(location);
      if ([selection.current, selection.previous, selection.pending, t?.from, t?.to].some(r => r?.id === old.id)) return;
    } catch { return; /* Unreadable: keep it; stage 0 prunes at its next start. */ }
    await rm(join(location.releases, old.id), { recursive: true, force: true }).catch(() => {});
  }

  /** The one download of `info` (a running one of that version is it): downloaded, verified and installed, not switched. */
  function prepare(channel, info) {
    if (staging && staging.version === info.version && staging.state !== 'failed') return staging;
    const previous = staging;
    previous?.controller.abort();
    const controller = new AbortController();
    const entry = { version: info.version, channel, info, origins: effectiveOrigins(channel, self.dir), controller, state: 'downloading' };
    staging = entry;
    entry.promise = (async () => {
      await previous?.promise.catch(() => {});
      if (controller.signal.aborted) throw new Failure('update-replaced');
      const { bavail, bsize } = await statfs(location.root);
      if (controller.signal.aborted) throw new Failure('update-replaced');
      const room = { version: info.version, needBytes: spaceNeeded(info), availableBytes: Number(bavail) * Number(bsize) };
      if (room.availableBytes < room.needBytes) {
        space = room;
        throw new Failure('download-space');
      }
      space = undefined;
      const candidate = await stageLow(location, channel, info, entry.origins, new Set([self.id]), controller.signal);
      await writeJson(stagedPath(location), ref(candidate), '.staged-');
      entry.ref = candidate;
      entry.state = 'ready';
      diagnostic('update-staged');
      await drop(previous?.ref ?? earlier);
      earlier = undefined;
      return candidate;
    })();
    entry.promise.catch(error => {
      if (staging === entry) entry.state = 'failed';
      if (!controller.signal.aborted) diagnostic(`update-stage-${reasonOf(error, 'failed')}`);
    });
    return entry;
  }

  async function run() {
    const found = await latest(self);
    answer = checkAnswer(self, found);
    if (answer.upgradable && ready() && !busy()) prepare(found.channel, found.info);
    return view();
  }

  /** `check` for the station: the last answer, or a check now (`now`, or none yet); checks that overlap are one. */
  async function check({ now = false } = {}) {
    if (!now && answer) return view();
    checking ??= run().finally(() => { checking = undefined; });
    return checking;
  }

  function schedule(ms) {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(() => void tick(), ms).unref();
  }

  async function tick() {
    if (stopped) return;
    if (!ready()) return schedule(UPDATE_RETRY_MS);
    try {
      await check({ now: true });
      schedule(UPDATE_PERIOD_MS);
    } catch (error) {
      diagnostic(`update-check-${reasonOf(error, 'failed')}`);
      schedule(UPDATE_RETRY_MS);
    }
  }

  /**
   * 「更新到 `version`」: the release that one download installs — at once when it is in, after it when it is still
   * downloading (never again from the start), else after a check now and that download. Throws the reason it cannot
   * (channel-version-changed, base-required, download-space, a download's). Without a version (a revert): any running
   * download stops first, so that a switch never runs beside one.
   */
  async function take(version) {
    let entry = staging;
    if (version === undefined || !entry || entry.version !== version || entry.state === 'failed') {
      if (entry?.state === 'downloading') {
        entry.controller.abort();
        await entry.promise.catch(() => {});
      }
      if (version === undefined) return;
      const found = await latest(self);
      answer = checkAnswer(self, found);
      if (found.info.version !== version) throw new Failure('channel-version-changed');
      if (answer.blocked) throw new Failure('base-required');
      entry = prepare(found.channel, found.info);
    }
    return { candidate: await entry.promise };
  }

  return {
    check, take,
    /** The first check now (the release runs, or its switch just committed). */
    start: () => schedule(0),
    /** Stops the timer and any download; resolves once its install child has exited (cleaned up, or killed). */
    stop() {
      stopped = true;
      clearTimeout(timer);
      staging?.controller.abort();
      return Promise.all([...running]).then(() => {});
    },
  };
}
