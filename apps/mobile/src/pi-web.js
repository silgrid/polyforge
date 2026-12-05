export function workstationOrigin(value) {
  const input = value.trim();
  if (/^https:\/\/[^\s/@?#\\]+\/?$/i.test(input)) {
    try {
      const url = new URL(input);
      if (url.protocol === 'https:' && url.hostname) return url.origin;
    } catch { /* report one validation error below */ }
  }
  throw new Error('Enter an HTTPS origin, for example https://workstation.local:8443');
}

export function isSessionId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 160
    && !/[^A-Za-z0-9._-]/.test(id) && id !== '.' && id !== '..';
}

export class HttpError extends Error {
  constructor(status) {
    super(`Pi Web returned HTTP ${status}`);
    this.status = status;
  }
}

export class ProtocolError extends Error {}
export class SubscriptionExpired extends HttpError {}

async function json(transport, operation, options) {
  const { status, body } = await transport.request(operation, options);
  if (status !== 200) throw new HttpError(status);
  try {
    return JSON.parse(body);
  } catch {
    throw new ProtocolError('Expected JSON from Pi Web');
  }
}

// The Pi Web stream contains JSON data frames. Decode across byte and line boundaries.
export function readSse(onEvent) {
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  let size = 0;
  const limit = 1024 * 1024;

  function line(value) {
    if (!value) {
      if (data.length) {
        let event;
        try { event = JSON.parse(data.join('\n')); } catch { /* ignore malformed frames */ }
        if (typeof event?.type === 'string') onEvent(event);
      }
      data = [];
      size = 0;
    } else if (value === 'data' || value.startsWith('data:')) {
      const part = value.slice(5).replace(/^ /, '');
      size += part.length + 1;
      if (size > limit) throw new ProtocolError('Pi Web event exceeds the lab size limit');
      data.push(part);
    }
  }

  return (chunk) => {
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < pending.length; i++) {
      const char = pending[i];
      if (char !== '\r' && char !== '\n') continue;
      if (char === '\r' && i + 1 === pending.length) break;
      line(pending.slice(start, i));
      if (char === '\r' && pending[i + 1] === '\n') i++;
      start = i + 1;
    }
    pending = pending.slice(start);
    if (pending.length > limit) throw new ProtocolError('Pi Web event line exceeds the lab size limit');
  };
}

export function createPiWebApi(transport) {
  return {
    open: (origin) => transport.open(origin),
    close: () => transport.close(),
    async auth(signal) {
      const auth = await json(transport, 'auth', { signal });
      if (typeof auth?.enabled !== 'boolean' || typeof auth.authenticated !== 'boolean') {
        throw new ProtocolError('Unexpected Pi Web authentication response');
      }
      return auth;
    },
    async signIn(password, signal) {
      const result = await json(transport, 'signIn', { password, signal });
      if (result?.ok !== true) throw new ProtocolError('Unexpected Pi Web sign-in response');
    },
    async sessions(signal) {
      const list = await json(transport, 'sessions', { signal });
      if (!Array.isArray(list?.sessions)) throw new ProtocolError('Unexpected Pi Web session list');
      const running = new Set(Array.isArray(list.runningSessionIds) ? list.runningSessionIds : []);
      return {
        version: Number.isSafeInteger(list.sessionListVersion) ? list.sessionListVersion : null,
        sessions: list.sessions.filter((row) => isSessionId(row?.id)).map(({ id, name }) => ({
          id, name: typeof name === 'string' ? name : '', running: running.has(id),
        })),
      };
    },
    async renewLease(sessionId, signal) {
      const reply = await json(transport, 'lease', { sessionId, signal });
      if (reply?.success !== true) throw new ProtocolError('Unexpected Pi Web lease response');
    },
    async events(id, signal, onEvent) {
      const status = await transport.stream(id, { signal, onChunk: readSse(onEvent) });
      if (status === 404 || status === 410) throw new SubscriptionExpired(status);
      if (status !== 200) throw new HttpError(status);
    },
  };
}
