import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { ProtocolError, workstationOrigin } from './pi-web.js';

const Workstation = registerPlugin('Workstation');
const originKey = 'workstation.httpsOrigin';
let sequence = 0;
const nextId = () => String(++sequence);

export const isIPhoneApp = () => Capacitor.getPlatform() === 'ios';

export function originPreference(store = Preferences) {
  return {
    async get() {
      const { value } = await store.get({ key: originKey });
      try { return workstationOrigin(value ?? ''); } catch { return ''; }
    },
    set(value) { return store.set({ key: originKey, value: workstationOrigin(value) }); },
    clear() { return store.remove({ key: originKey }); },
  };
}

export async function bindAppState(connection, app = App) {
  let observed = false;
  const listener = await app.addListener('appStateChange', ({ isActive }) => {
    observed = true;
    connection.setActive(isActive);
  });
  try {
    const { isActive } = await app.getState();
    if (!observed) connection.setActive(isActive);
    return () => listener.remove();
  } catch (error) {
    await listener.remove();
    throw error;
  }
}

export async function createNativeTransport(plugin = Workstation) {
  const streams = new Map();
  const listener = await plugin.addListener('streamBytes', ({ requestId, bytes }) => streams.get(requestId)?.(bytes));
  let connectionId;

  async function perform(operation, { password, sessionId, signal, onChunk }) {
    if (signal.aborted) throw new Error('Workstation request cancelled');
    const requestId = nextId();
    const address = { connectionId, requestId };
    const cancel = () => { void plugin.cancel(address).catch(() => {}); };
    let parseError;
    if (onChunk) {
      streams.set(requestId, (bytes) => {
        if (signal.aborted || parseError) return;
        try {
          onChunk(Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0)));
        } catch (error) {
          parseError = error;
          cancel();
        }
      });
    }
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const response = await plugin.perform({ ...address, operation, password, sessionId });
      if (parseError) throw parseError;
      return response;
    } catch (error) {
      if (parseError) throw parseError;
      if (error.code === 'PROTOCOL' || error.code === 'TLS') throw new ProtocolError(error.message);
      throw error;
    } finally {
      streams.delete(requestId);
      signal.removeEventListener('abort', cancel);
    }
  }

  function close() {
    if (!connectionId) return Promise.resolve();
    const id = connectionId;
    connectionId = undefined;
    return plugin.close({ connectionId: id });
  }

  return {
    open(origin) {
      connectionId = nextId();
      return plugin.open({ connectionId, origin });
    },
    close,
    async dispose() {
      try { await close(); } finally { await listener.remove(); }
    },
    request: perform,
    async stream(sessionId, options) {
      const response = await perform('events', { ...options, sessionId });
      return response.status;
    },
  };
}
