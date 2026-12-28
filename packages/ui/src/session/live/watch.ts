import { errorText, randomUuid } from '@polyforge/contract';
import type { Event, Lease } from '@polyforge/contract';
import { call } from '../../kit/transport.ts';
import type { Scope } from './view.ts';

export const watched = (lease: Lease) => lease.running || lease.awaiting || Boolean(lease.background);
const retryDelays = [300, 900, 1_800, 4_000, 8_000, 10_000];
const stableStreamMs = 15_000;
const wakeAfterMs = 20_000;

export function createWatch(scope: Scope, { onLost, onCaughtUp, restore, poll, queued, flush }: {
  onLost: (kept: boolean) => void;
  onCaughtUp: () => void;
  restore: (replaced: boolean) => Promise<Lease | undefined>;
  poll: () => void;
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
  let watcher: { token: string; promise: Promise<boolean>; resolve: (resumed: boolean) => void; reject: (error: Error) => void } | undefined;
  let connectedToken: string | undefined;
  let resumeToken: string | undefined;
  let awayAt = 0;

  const unwatch = (token: string) => call(transport, 'unwatch', { key, watch: token }).catch(() => undefined);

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

  function failed(text: string, refused = false) {
    if (refused && resumeToken) {
      resumeToken = undefined;
      retryAttempt = 0;
    }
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
      if (watched(lease) || queued()) await start();
      else cleared();
      return true;
    } catch { return false; }
    finally {
      retryInFlight = false;
      scheduleRecovery();
      flush();
    }
  }

  function retry() {
    retryAttempt = 0;
    return down ? recover() : again();
  }

  function away() { if (!awayAt) awayAt = Date.now(); }
  function backFromAway() {
    const long = awayAt > 0 && Date.now() - awayAt >= wakeAfterMs;
    awayAt = 0;
    return long;
  }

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
    open: () => start(),
    detach, failed, retry,
    cleared,
    stop() {
      suspended = true;
      if (!watcher) return;
      void unwatch(watcher.token);
      watcher = undefined;
      view.setReady(false);
    },
    connected({ resumed, resumable }: Extract<Event, { type: 'connected' }>) {
      connectedAt = Date.now();
      connectedToken = resumable ? watcher?.token : undefined;
      const gap = resumeToken !== undefined && !resumed;
      resumeToken = undefined;
      down = false;
      view.setStreamError('');
      return gap;
    },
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
    get down() { return down; },
    get recovering() { return retryInFlight; },
    get stopped() { return suspended; },
  };
}
