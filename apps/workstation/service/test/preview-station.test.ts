// carries: apps/workstation/service/preview.ts apps/workstation/service/station.ts apps/workstation/service/src.ts
// The preview end to end (polyforge#286 dev.31 PREVIEW): the station as the launcher starts it (src.ts, its engine in
// process), a small HTTP server with a WebSocket and the repository's own Vite as dev servers in processes of their
// own, everything reached through /preview/<port>/ with the host login. Hermetic: HOME, the config and the data dir in
// a fresh temp dir, no process.env inherited but PATH, an AIHub address nothing listens on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWebSocket } from './preview-ws.ts';

const T = { timeout: 120_000 };
const service = fileURLToPath(new URL('..', import.meta.url));
const workflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const vite = fileURLToPath(new URL('../../../../node_modules/vite/bin/vite.js', import.meta.url));
const upstreamScript = fileURLToPath(new URL('./preview-upstream.mjs', import.meta.url));
const password = 'fixture preview password';
const PATH = process.env.PATH ?? '/usr/bin:/bin';

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

type Later = (step: () => unknown) => void;

/**
 * Ends what the test set up once it is over, passed or failed: the steps in reverse order (the temp dir, set up first,
 * goes last, once nothing writes into it), each one even when an earlier one threw, the first error thrown after the
 * last step. One t.after rather than one per step: a t.after that throws skips every one after it, and when the temp
 * dir's removal threw (Vite's dependency optimizer still writing under .vite/) the dev servers were never killed and
 * kept the test file open until the run's watchdog.
 */
function teardown(t: TestContext): Later {
  const steps: (() => unknown)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const step of steps.reverse()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'the teardown failed');
  }, { timeout: 30_000 });
  return step => { steps.push(step); };
}

/** Starts `args` in `cwd` and waits until its output matches `ready`; killed, and waited for, when the test ends. */
async function start(later: Later, args: string[], cwd: string, env: Record<string, string>, ready: RegExp): Promise<{ child: ChildProcess; said: () => string; match: RegExpExecArray }> {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  later(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    // a process it started may still hold the other end of these pipes
    child.stdout!.destroy();
    child.stderr!.destroy();
  });
  let said = '';
  let timer: NodeJS.Timeout | undefined;
  const match = await new Promise<RegExpExecArray>((resolve, reject) => {
    const take = (chunk: Buffer) => {
      said += chunk.toString();
      const found = ready.exec(said);
      if (found) resolve(found);
    };
    child.stdout!.on('data', take);
    child.stderr!.on('data', take);
    child.once('exit', code => reject(new Error(`${args.join(' ')} exited ${code}: ${said}`)));
    timer = setTimeout(() => reject(new Error(`${args.join(' ')} never got ready: ${said}`)), 60_000);
  }).finally(() => clearTimeout(timer));
  return { child, said: () => said, match };
}

test('a WebSocket server and Vite in the host open through the real station\'s /preview/<port>/, hot reload included', T, async t => {
  const later = teardown(t);
  const dir = await mkdtemp(join(tmpdir(), 'pf-preview-station-'));
  // last of all, after every process is gone; the retries outlast a file a dying process's helper still writes
  later(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(dir, 'home');
  const configDir = join(home, '.config', 'polyforge');
  const workspace = join(dir, 'workspace');
  const data = join(dir, 'data');
  const app = join(workspace, 'demo', 'app');
  for (const path of [configDir, app, join(workspace, 'demo', 'ws'), join(dir, 'state')]) await mkdir(path, { recursive: true });
  const config = join(configDir, 'cli.toml');
  await writeFile(config, 'user_id = "usr_owner"\n', { mode: 0o600 });
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  await start(later, ['--conditions=source', '--disable-warning=ExperimentalWarning', join(service, 'src.ts'),
    '--config', config, '--data-dir', data, '--workflows-dir', workflows, '--server', 'http://127.0.0.1:9', '--api-key', 'k-preview',
    '--machine-id', 'm-preview', '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'], dir, {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: join(dir, 'station.sock'), PATH,
    PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_PORT: String(port), PF_STATION_STATE: join(dir, 'state'),
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf'),
  }, /Workstation listening/);
  const auth = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(auth.status, 200);
  const cookie = auth.headers.get('set-cookie')!.split(';', 1)[0];

  // A small server with a WebSocket: its page, and messages both ways.
  const ws = await start(later, [upstreamScript], join(workspace, 'demo', 'ws'), { PATH }, /listening (\d+)/);
  const wsPort = Number(ws.match[1]);
  const page = await fetch(`${origin}/preview/${wsPort}/`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), `<p>upstream GET /preview/${wsPort}/</p>`);
  const socket = await openWebSocket(port, `/preview/${wsPort}/live`, { host, cookie, origin });
  assert.ok(socket.upgraded, JSON.stringify(socket));
  later(() => socket.socket.destroy());
  assert.deepEqual(JSON.parse(await socket.next()), { host: `localhost:${wsPort}`, origin: `http://localhost:${wsPort}`, cookie: null });
  socket.send('ping from the page');
  assert.equal(await socket.next(), 'echo:ping from the page');

  // The repository's Vite under the base the session rules name: its page, its client and its hot-reload socket.
  await writeFile(join(app, 'index.html'), '<!doctype html><html><body><p id="app">preview fixture</p><script type="module" src="./main.js"></script></body></html>\n');
  await writeFile(join(app, 'main.js'), 'document.querySelector("#app").textContent = "loaded";\n');
  const vitePort = await freePort();
  await start(later, [vite, '--base', `/preview/${vitePort}/`, '--port', String(vitePort), '--strictPort', '--host', '127.0.0.1', '--clearScreen', 'false'],
    app, { PATH, HOME: home }, /ready in/);
  const index = await fetch(`${origin}/preview/${vitePort}/`, { headers: { cookie } });
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, new RegExp(`/preview/${vitePort}/@vite/client`));
  const client = await fetch(`${origin}/preview/${vitePort}/@vite/client`, { headers: { cookie } });
  assert.equal(client.status, 200);
  const token = /const wsToken = "([^"]+)"/.exec(await client.text())?.[1];
  assert.ok(token, 'Vite\'s client names its token');
  const module = await fetch(`${origin}/preview/${vitePort}/main.js`, { headers: { cookie } });
  assert.equal(module.status, 200);
  assert.match(await module.text(), /loaded/);
  const hot = await openWebSocket(port, `/preview/${vitePort}/?token=${token}`, { host, cookie, origin, 'sec-websocket-protocol': 'vite-hmr' });
  assert.ok(hot.upgraded, JSON.stringify(hot));
  later(() => hot.socket.destroy());
  assert.equal(hot.headers['sec-websocket-protocol'], 'vite-hmr');
  assert.deepEqual(JSON.parse(await hot.next()), { type: 'connected' });
  // Without its token Vite refuses a browser's socket; the refusal reaches the page as Vite answered it.
  const tokenless = await openWebSocket(port, `/preview/${vitePort}/`, { host, cookie, origin, 'sec-websocket-protocol': 'vite-hmr' });
  assert.equal(tokenless.upgraded, false);

  // The page's list names both, with their command and folder.
  const listed = await fetch(`${origin}/api/preview/ports`, { headers: { cookie } });
  assert.equal(listed.status, 200);
  const { ports } = await listed.json() as { ports: { port: number; process: string | null; cwd: string | null }[] };
  assert.deepEqual(ports.find(row => row.port === wsPort), { port: wsPort, process: 'node preview-upstream.mjs', cwd: 'demo/ws' });
  const viteRow = ports.find(row => row.port === vitePort);
  assert.equal(viteRow?.cwd, 'demo/app');
  assert.match(viteRow?.process ?? '', new RegExp(`^node vite\\.js --base /preview/${vitePort}/`));
  assert.equal(ports.some(row => row.port === port), false);
});
