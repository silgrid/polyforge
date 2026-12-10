// The host's own update watch (boot/CONTRACT.md 附录 H, launcher/README.md「后台预下载」): the supervisor checks the
// host's channels by itself, whether or not a page is open — once it runs (after its switch committed), then every
// UPDATE_PERIOD_MS, UPDATE_RETRY_MS after a check that failed (offline, a channel out of reach: no answer changes, no
// error shows). A newer release that fits this image is downloaded, verified and installed beside the running one, not
// switched to: <c>/staged.json names it, so stage 0 keeps it across restarts, and 「更新到 X」 goes straight to the
// switch (supervise.mjs upgrade, take). One staged release at most: a newer one replaces it and the older directory goes.
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { checkAnswer, effectiveOrigins, latest } from './channel.mjs';
import { diagnostic, Failure, newer, reasonOf, ref, release, writeJson } from './common.mjs';
import { stage } from './release.mjs';
import { readSelection, readTransition } from './transition.mjs';

const knob = (name, fallback) => Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback;
export const UPDATE_PERIOD_MS = knob('PF_LAUNCHER_TEST_UPDATE_PERIOD_MS', 6 * 60 * 60 * 1000);
export const UPDATE_RETRY_MS = knob('PF_LAUNCHER_TEST_UPDATE_RETRY_MS', 30 * 60 * 1000);

export const stagedPath = location => join(location.root, 'staged.json');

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
  let timer;
  let stopped = false;
  // What an earlier run of this release, or the release before it, staged: kept while it is still the newest.
  let earlier = readStaged(location);
  if (earlier && !newer(earlier.version, self.version)) {
    earlier = undefined;
    void rm(stagedPath(location), { force: true }).catch(() => {});
  }

  const view = () => ({ ...answer,
    ...(staging && staging.version === answer.latest && staging.state !== 'failed' && answer.upgradable && { staged: staging.state }) });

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

  function prepare(channel, info) {
    if (staging && staging.version === info.version && staging.state !== 'failed') return;
    const previous = staging;
    previous?.controller.abort();
    const controller = new AbortController();
    const entry = { version: info.version, channel, info, origins: effectiveOrigins(channel, self.dir), controller, state: 'downloading' };
    staging = entry;
    entry.promise = (async () => {
      await previous?.promise.catch(() => {});
      if (controller.signal.aborted) throw new Failure('update-replaced');
      const candidate = await stage(location, channel, info, entry.origins, { signal: controller.signal, exclude: new Set([self.id]) });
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
   * For an upgrade to `version`: the staged release when it is that version (its download goes on, never again from the
   * start) as {channel, info, origins, candidate}; else (or without a version: a revert) undefined, after any other
   * download stopped, so that two installs never share downloads/.
   */
  async function take(version) {
    const entry = staging;
    if (entry && version !== undefined && entry.version === version && entry.state !== 'failed') {
      try { return { channel: entry.channel, info: entry.info, origins: entry.origins, candidate: await entry.promise }; }
      catch { /* The upgrade installs it itself. */ }
    }
    if (entry?.state === 'downloading') {
      entry.controller.abort();
      await entry.promise.catch(() => {});
    }
  }

  return {
    check, take,
    /** The first check now (the release runs, or its switch just committed). */
    start: () => schedule(0),
    stop() {
      stopped = true;
      clearTimeout(timer);
      staging?.controller.abort();
    },
  };
}
