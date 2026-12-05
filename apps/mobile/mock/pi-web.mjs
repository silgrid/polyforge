import { randomUUID } from 'node:crypto';

export const mockPassword = 'lab-only';
const cookieName = 'pi_web_session';

export function createPiMock({ ttlMs = 120_000, heartbeatMs = 1000, recordRequests = true } = {}) {
  const tokens = new Map();
  const rows = [
    { id: 'demo', name: 'Demo session' },
    { id: 'gone', name: 'Expired subscription (410)' },
    { id: 'drop-once', name: 'Stream closes once' },
  ];
  const unavailable = new Map([['gone', 410]]);
  const dropOnce = new Set(['drop-once']);
  const streams = new Map();
  const requests = [];
  let version = 1;
  let running = [];

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const event = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  async function handle(req, res) {
    const path = req.url;
    const token = req.headers.cookie?.split('; ').find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const authenticated = (tokens.get(token) ?? 0) > Date.now();
    if (recordRequests) requests.push({ method: req.method, path, authenticated });
    if (path === '/api/web-auth' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return json(res, 413, { error: 'Too large' });
      }
      let password;
      try { password = JSON.parse(body)?.password; } catch { /* handled below */ }
      if (password !== mockPassword) return json(res, 401, { error: 'Invalid password' });
      for (const [storedToken, expiresAt] of tokens) {
        if (expiresAt <= Date.now()) tokens.delete(storedToken);
      }
      const value = randomUUID();
      tokens.set(value, Date.now() + ttlMs);
      res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.ceil(ttlMs / 1000)}`);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/web-auth' && req.method === 'GET') {
      return json(res, 200, { enabled: true, authenticated });
    }
    const leaseId = /^\/api\/agent\/([\w.-]+)\/lease$/.exec(path)?.[1];
    if (req.method === 'POST' && leaseId) {
      if (!authenticated) return json(res, 401, { error: 'Sign-in required' });
      return json(res, 200, {
        success: true, running: running.includes(leaseId), awaitingInput: false, subagentsActive: false,
      });
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    if (!authenticated) return json(res, 401, { error: 'Sign-in required' });
    if (path === '/api/sessions?summary=1') {
      return json(res, 200, { sessions: rows, sessionListVersion: version, runningSessionIds: running });
    }
    const id = /^\/api\/agent\/([\w.-]+)\/events$/.exec(path)?.[1];
    if (unavailable.has(id)) return json(res, unavailable.get(id), { error: 'Subscription unavailable' });
    if (!rows.some((row) => row.id === id)) return json(res, 404, { error: 'Session not found' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
    res.write(':\n\n');
    streams.set(res, id);
    const timer = setInterval(() => event(res, { type: 'heartbeat' }), heartbeatMs);
    res.once('close', () => {
      clearInterval(timer);
      streams.delete(res);
    });
    event(res, { type: 'connected', sessionId: id, isStreaming: running.includes(id) });
    if (dropOnce.delete(id)) res.end();
  }

  return {
    handler(req, res) { void handle(req, res).catch(() => res.destroy()); },
    requests,
    streams,
    expireAuth() { tokens.clear(); },
    rejectStream(id, status) { unavailable.set(id, status); },
    remove(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index !== -1) rows.splice(index, 1);
      version++;
    },
    setRunning(ids) {
      running = ids;
      version++;
      for (const [res, id] of streams) event(res, { type: running.includes(id) ? 'agent_start' : 'agent_end' });
    },
  };
}
