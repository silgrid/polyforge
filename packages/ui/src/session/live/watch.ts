import { errorText, randomUuid } from '@polyforge/contract';
import type { Event, Lease } from '@polyforge/contract';
import { call } from '../../kit/transport.ts';
import type { Scope } from './view.ts';

/** The session has something to follow. */
export const watched = (lease: Lease) => lease.running || lease.awaiting || Boolean(lease.background);
/** A lost session's next try, the last one again and again until it is back. */
const retryDelays = [300, 900, 1_800, 4_000, 8_000, 10_000];
/** A watch that lasted this long was back for good: the next loss starts from the first delay. */
const stableStreamMs = 15_000;
/** Away this long (a phone asleep, the app in the background), a watch that looks connected is watched again on return. */
const wakeAfterMs = 20_000;

/** The session's event stream: watched, lost, and got back. */
export function createWatch(scope: Scope, { onLost, onCaughtUp, restore, poll, queued, flush }: {
  /** `kept`: the next watch may catch up with what is missed. */
  onLost: (kept: boolean) => void;
  onCaughtUp: () => void;
  /**
   * Reads the state and the history again; undefined when either failed. `replaced`: a new watch has already replaced
   * what was streaming.
   */
  restore: (replaced: boolean) => Promise<Lease | undefined>;
  /** Reads the state if it is due. */
  poll: () => void;
  /** Whether a message waits to go. */
  queued: () => boolean;
  flush: () => void;
}) {
  const { transport, address, view } = scope;
  const { key } = address;
  let down = false;
  let suspended = false;
  let connectedAt = 0;
  let retryAttempt = 0;
  let retryInFlight = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // `resumed`: the watch caught up with what the view missed.
  let watcher: { token: string; promise: Promise<boolean>; resolve: (resumed: boolean) => void; reject: (error: Error) => void } | undefined;
  // `connectedToken`: the connected watch's, on a host that keeps the session's journal. `resumeToken`: a lost one's,
  // to catch up from where it stood.
  let connectedToken: string | undefined;
  let resumeToken: string | undefined;
  let awayAt = 0;

  const unwatch = (token: string) => call(transport, 'unwatch', { key, watch: token }).catch(() => undefined);

  /** `again` with `resume`: a lost watch's token. Resolves with whether it caught up. */
  function start(again?: string, resume = false) {
    if (watcher) return watcher.promise;
    suspended = false;
    const token = again ?? randomUuid();
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    watcher = { token, promise, resolve, reject };
    void call(transport, 'watch', { ...address, watch: token, ...(resume && { resume: true as const }) }).catch(failure => {
      if (!scope.closed && watcher?.token === token) failed(errorText(failure));
    });
    return promise;
  }

  /** `refused`: the host would not go on with this watch. */
  function failed(text: string, refused = false) {
    if (refused && resumeToken) {
      resumeToken = undefined;
      retryAttempt = 0;
    }
    // The view keeps what it shows until the host says it keeps none of what was missed.
    if (watcher && watcher.token === connectedToken) resumeToken = watcher.token;
    connectedToken = undefined;
    if (watcher) {
      watcher.reject(new Error(text));
      void unwatch(watcher.token);
      watcher = undefined;
    }
    if (connectedAt && Date.now() - connectedAt >= stableStreamMs) retryAttempt = 0;
    connectedAt = 0;
    down = true;
    onLost(resumeToken !== undefined);
    view.setReady(false);
    view.setStreamError(text);
    scheduleRecovery();
  }

  function cleared() {
    down = false;
    retryAttempt = 0;
    view.setStreamError('');
  }

  /** A Step's record view falls back to history: no stream failure. `ended`: nor one before it. */
  function detach(ended = false) {
    const old = watcher;
    if (old) {
      watcher = undefined;
      connectedToken = undefined;
      old.promise.catch(() => undefined);
      old.resolve(false);
      void unwatch(old.token);
      view.setReady(false);
    }
    if (!ended) return;
    down = false;
    view.setStreamError('');
  }

  /**
   * The watch may have died without an error (a phone that slept or changed networks). It catches up from where it
   * stood on a host that keeps the session's journal, else joins the reply as it stands. False when the new watch
   * failed (failed() says why and retries).
   */
  async function again() {
    const old = watcher;
    if (!old || scope.closed) return true;
    const token = old.token === connectedToken ? old.token : undefined;
    watcher = undefined;
    connectedToken = undefined;
    old.promise.catch(() => undefined);
    old.reject(new Error('正在重新连接实时事件。'));
    // The same token watches again only after its channel closed, or the late close would end the new one.
    const closing = unwatch(old.token);
    if (token) {
      resumeToken = token;
      await closing;
      if (scope.closed || watcher) return true;
    }
    try {
      await start(token, Boolean(token));
      return true;
    } catch { return false; }
  }

  function scheduleRecovery() {
    if (scope.closed || retryInFlight || retryTimer !== undefined) return;
    if (!down || document.visibilityState !== 'visible') {
      view.setRetrying(false);
      return;
    }
    view.setRetrying(true);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (document.visibilityState === 'visible') void recover();
      else view.setRetrying(false);
    }, retryDelays[Math.min(retryAttempt++, retryDelays.length - 1)]);
  }

  async function recover() {
    if (scope.closed || retryInFlight) return false;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryInFlight = true;
    view.setRetrying(true);
    try {
      // Only a host that keeps none of what was missed (a gap too long, a restarted service) makes the view read the
      // history again.
      let replaced = false;
      if (resumeToken) {
        try { replaced = !await start(resumeToken, true); } catch { return false; }
        if (scope.closed) return false;
        if (!replaced) {
          onCaughtUp();
          return true;
        }
      }
      const lease = await restore(replaced);
      if (!lease) return false;
      // With something to follow, or to send, the session is back once its watch connects, not before.
      if (watched(lease) || queued()) await start();
      else cleared();
      return true;
    } catch { return false; /* failed() has published the stream error */ }
    finally {
      retryInFlight = false;
      scheduleRecovery();
      flush();
    }
  }

  /** Now, not after the rest of the backoff. */
  function retry() {
    retryAttempt = 0;
    return down ? recover() : again();
  }

  function away() { if (!awayAt) awayAt = Date.now(); }
  /** The absence ends here. */
  function backFromAway() {
    const long = awayAt > 0 && Date.now() - awayAt >= wakeAfterMs;
    awayAt = 0;
    return long;
  }

  /**
   * Back from where a visibility change may not say so (pageshow, window focus, the network back online): a lost
   * watch reconnects now; a watch that looks connected is watched again after a long absence or a new network, and a
   * due status read runs.
   */
  function wake(fresh: boolean) {
    const long = backFromAway();
    if (scope.closed || document.visibilityState !== 'visible') return;
    if (down) return onVisibility();
    if (fresh || long) void again();
    poll();
  }

  function onVisibility() {
    if (document.visibilityState !== 'visible') away();
    else if (!scope.closed && !down && backFromAway()) void again();
    if (!scope.closed && document.visibilityState === 'visible' && !down) poll();
    if (scope.closed || document.visibilityState !== 'visible' || !down) return scheduleRecovery();
    void retry();
  }

  const onPageShow = (event: PageTransitionEvent) => wake(event.persisted);
  const onFocus = () => wake(false);
  const onOnline = () => wake(true);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('pagehide', away);
  window.addEventListener('blur', away);
  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onOnline);

  return {
    /** Resolves once it is connected, with whether it caught up; the one already there is kept. */
    open: () => start(),
    again, detach, failed, retry,
    /** The host answered, and would not: no outage. */
    cleared,
    /** It stays off until the next open(). */
    stop() {
      suspended = true;
      if (!watcher) return;
      void unwatch(watcher.token);
      watcher = undefined;
      view.setReady(false);
    },
    /** Its first event. Whether the host keeps none of what the lost watch missed. */
    connected({ resumed, resumable }: Extract<Event, { type: 'connected' }>) {
      connectedAt = Date.now();
      connectedToken = resumable ? watcher?.token : undefined;
      const gap = resumeToken !== undefined && !resumed;
      resumeToken = undefined;
      down = false;
      view.setStreamError('');
      return gap;
    },
    /** After connected(), once the view knows what the watch missed: whoever waits for the watch goes on. */
    ready(resumed: boolean) {
      view.setReady(true);
      watcher?.resolve(resumed);
    },
    dispose() {
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', away);
      window.removeEventListener('blur', away);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      if (!watcher) return;
      watcher.reject(new Error('会话已切换。'));
      void unwatch(watcher.token);
    },
    get token() { return watcher?.token; },
    /** The connection to the session is lost. */
    get down() { return down; },
    get recovering() { return retryInFlight; },
    get stopped() { return suspended; },
  };
}
