import { HttpError, ProtocolError, SubscriptionExpired, workstationOrigin } from './pi-web.js';

const RETRY_MS = [1000, 2000, 4000, 8000, 15000];

function checkAbort(signal) {
  if (signal.aborted) throw new Error('Workstation request cancelled');
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export function createConnection(api, {
  retryMs = RETRY_MS, readyMs = 60_000, idleMs = 75_000, resyncMs = 30_000, leaseMs = 30_000,
} = {}) {
  let state = {
    origin: '', phase: 'disconnected', subscription: 'off', selectedId: null,
    sessions: [], version: null, authEnabled: null, notice: '',
  };
  let active = true;
  let opened = Promise.resolve();
  let current;
  const listeners = new Set();
  const update = (patch) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  function stop() {
    current?.abort();
    current = undefined;
  }

  function publishList(list) {
    const missing = state.selectedId && !list.sessions.some(({ id }) => id === state.selectedId);
    update(missing ? { ...list, selectedId: null, subscription: 'expired', notice: 'Session is no longer listed' } : list);
    return missing;
  }

  async function sync(signal) {
    const auth = await api.auth(signal);
    checkAbort(signal);
    if (!auth.authenticated) throw new HttpError(401);
    update({ authEnabled: auth.enabled });
    const list = await api.sessions(signal);
    checkAbort(signal);
    return publishList(list);
  }

  async function watch(id, signal, onStable) {
    const stream = new AbortController();
    const cancel = () => stream.abort();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    let ready = false;
    let refreshing = false;
    let renewing = false;
    let leaseTimer;
    let failure;
    function fail(error) {
      if (stream.signal.aborted) return;
      failure = error;
      stream.abort();
    }
    const readyTimer = setTimeout(() => fail(new Error('Pi Web did not send its connected event')), readyMs);
    let idleTimer;
    async function resync() {
      if (refreshing || stream.signal.aborted) return;
      refreshing = true;
      try {
        if (await sync(stream.signal)) stream.abort();
      } catch (error) {
        fail(error);
      } finally {
        refreshing = false;
      }
    }
    async function renewLease() {
      if (renewing || stream.signal.aborted) return;
      renewing = true;
      try {
        await api.renewLease(id, stream.signal);
      } catch (error) {
        fail(error);
      } finally {
        renewing = false;
      }
    }
    const interval = setInterval(() => { void resync(); }, resyncMs);
    try {
      await api.events(id, stream.signal, (event) => {
        if (stream.signal.aborted) return;
        if (event.type === 'startup_error') {
          fail(new Error('Pi Web could not start the selected agent'));
          return;
        }
        if (!ready && event.type === 'connected' && event.sessionId === id) {
          ready = true;
          clearTimeout(readyTimer);
          update({ subscription: 'live', notice: '' });
          // The connected frame confirms that the agent was opened. Pi Web's SSE never renews it.
          void renewLease();
          leaseTimer = setInterval(() => { void renewLease(); }, leaseMs);
        }
        if (!ready) return;
        if (event.type === 'heartbeat') onStable();
        if (event.type === 'agent_start' || event.type === 'agent_end') void resync();
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => fail(new Error('Pi Web event stream stopped responding')), idleMs);
      });
      throw new Error('Pi Web closed the event stream');
    } catch (error) {
      throw failure ?? error;
    } finally {
      clearInterval(interval);
      clearInterval(leaseTimer);
      clearTimeout(readyTimer);
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', cancel);
      stream.abort();
    }
  }

  async function run(signal) {
    let retries = 0;
    for (;;) {
      let watching = false;
      try {
        await sync(signal);
        const id = state.selectedId;
        update({ phase: 'ready', subscription: id ? 'opening' : state.subscription });
        if (!id) return;
        watching = true;
        await watch(id, signal, () => { retries = 0; });
      } catch (error) {
        if (signal.aborted) return;
        if (error.status === 401) {
          update({ phase: 'sign-in', subscription: 'off', sessions: [], version: null, notice: 'Enter your Pi Web password' });
          return;
        }
        if (error instanceof SubscriptionExpired) {
          update({ selectedId: null, subscription: 'expired', notice: 'Subscription expired or session unavailable' });
          continue;
        }
        if (watching && !state.selectedId && state.subscription === 'expired') return;
        if (error instanceof ProtocolError || (error.status && error.status < 500 && error.status !== 408)) throw error;
        update({ phase: 'retrying', subscription: state.selectedId ? 'retrying' : state.subscription,
          notice: 'Connection interrupted. Retrying…' });
        await delay(retryMs[Math.min(retries++, retryMs.length - 1)], signal);
        if (signal.aborted) return;
      }
    }
  }

  function start(password) {
    stop();
    if (!state.origin || !active) return;
    current = new AbortController();
    const { signal } = current;
    update({ phase: 'syncing', notice: '', subscription: state.selectedId ? 'opening' : 'off' });
    void (async () => {
      try {
        await opened;
        checkAbort(signal);
        if (password !== undefined) {
          try {
            await api.signIn(password, signal);
          } catch (error) {
            if (signal.aborted) return;
            update({ phase: 'sign-in', subscription: 'off', notice: error.status === 429
              ? 'Pi Web paused sign-in attempts. Wait before trying again.'
              : error.status === 401 ? 'Pi Web rejected the password' : 'Sign-in failed. Check the workstation and retry.' });
            return;
          } finally {
            password = undefined;
          }
        }
        await run(signal);
      } catch (error) {
        if (!signal.aborted) update({ phase: 'error', subscription: 'off', notice: error.status === 403
          ? 'Pi Web rejected the request. Check its allowed hostname and HTTPS proxy settings.'
          : error instanceof HttpError || error instanceof ProtocolError ? error.message : 'Could not open the workstation connection' });
      }
    })();
  }

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect(value) {
      const origin = workstationOrigin(value);
      stop();
      update({ origin, selectedId: null, sessions: [], version: null, authEnabled: null,
        phase: active ? 'syncing' : 'paused', subscription: 'off', notice: '' });
      opened = Promise.resolve(api.open(origin));
      // A connection can be configured while inactive. The next foreground sync handles the error.
      void opened.catch(() => {});
      start();
      return origin;
    },
    signIn(password) {
      if (state.phase === 'sign-in' && password) start(password);
    },
    select(id) {
      if (state.sessions.some((session) => session.id === id)) {
        update({ selectedId: id });
        start();
      }
    },
    cancelSubscription() {
      update({ selectedId: null, subscription: 'off' });
      start();
    },
    refresh() { start(); },
    setActive(next) {
      if (active === next) return;
      active = next;
      if (active) start();
      else if (state.origin) {
        stop();
        update({ phase: 'paused', subscription: state.selectedId ? 'paused' : 'off', notice: '' });
      }
    },
    disconnect() {
      stop();
      update({ origin: '', phase: 'disconnected', subscription: 'off', selectedId: null,
        sessions: [], version: null, authEnabled: null, notice: '' });
      return api.close();
    },
  };
}
