// A target host B for the container tests (migrations-docker.test.ts): the migrations route with the real ssh tools on
// a Unix socket, driven through stdin/stdout, one JSON line per request ({method, path, body}) and per answer
// ({status, body}). Environment: PF_MIGX_STATE (state directory), PF_MIGX_WORKSPACE (the one registered workspace),
// PF_MIGX_HOSTNAME (B's name in the key comment), PF_MIGX_PIDFILE (optional: where B writes its pid, for a kill -9).
// No harness: 「导入」 lands the package and answers the no-harness error.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { HttpError, json } from '../http.ts';
import { createMigrations } from '../migrations.ts';

const state = process.env.PF_MIGX_STATE!;
const workspace = process.env.PF_MIGX_WORKSPACE!;
mkdirSync(state, { recursive: true, mode: 0o700 });
if (process.env.PF_MIGX_PIDFILE) writeFileSync(process.env.PF_MIGX_PIDFILE, String(process.pid));
const migrations = createMigrations({
  state,
  station: { host: '127.0.0.1', port: 30141, origin: new URL('http://127.0.0.1:30141') },
  workspaces: { registered: () => [{ path: workspace, name: 'w1' }], disabledAt: () => false, scope: { pairs: async () => [] } },
  store: { create() { throw new Error('no store'); }, update() {} },
  available: async () => false,
  initialOptions: () => undefined,
  prompt: () => {},
  hostName: process.env.PF_MIGX_HOSTNAME ?? 'hostb',
});
const socket = join(state, 'driver.sock');
rmSync(socket, { force: true });
const server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://b.test');
  void migrations.handle(req, res, url, { token: 't', verify: () => {}, origin: new URL('http://b.test') })
    .then(done => { if (!done) json(res, 404, { error: 'Not found.' }); })
    .catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
      else json(res, 500, { error: String(error) });
    });
});
server.listen(socket, () => process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid })}\n`));

function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: body === undefined ? {} : { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode!, body: JSON.parse(text) }); } catch { resolve({ status: res.statusCode!, body: { bytes: text.length } }); }
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const { method, path, body } = JSON.parse(line);
  void call(method, path, body).then(answer => process.stdout.write(`${JSON.stringify(answer)}\n`),
    error => process.stdout.write(`${JSON.stringify({ status: 0, body: { error: String(error) } })}\n`));
});
lines.on('close', () => { void migrations.close().then(() => { server.close(); process.exit(0); }); });
