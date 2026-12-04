// carries: apps/workstation/service/hub-key.ts
// The launcher's library call (O-a; launcher/hub.mjs bindHubKey through station/hub-key.mjs): `pf config set server`,
// `pf config set user_id`, then `cell rotate-key default`, against a stand-in station socket. Runs with
// --conditions=source (the workspace packages' TypeScript). Every path is under a temporary directory: HOME and
// XDG_CONFIG_HOME of this process point there before anything loads.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'hub-key-test-'));
process.env.HOME = join(root, 'home');
process.env.XDG_CONFIG_HOME = join(root, 'xdg');
const { bindHubKey } = await import('../hub-key.ts');

const body = (req: IncomingMessage): Promise<string> => new Promise((resolve) => {
  let text = '';
  req.on('data', (chunk) => { text += chunk; }).on('end', () => resolve(text));
});

test('binds the default Cell: server and user_id written and reloaded, the key verified by the Host, written and applied', { timeout: 30_000 }, async (t) => {
  const config = join(root, 'xdg', 'polyforge', 'cli.toml');
  mkdirSync(join(root, 'xdg', 'polyforge'), { recursive: true });
  writeFileSync(config, '# config\n', { mode: 0o600 });
  const socket = join(root, 'daemon.sock');
  const seen: { method: string; url: string; body: string; profile: string | undefined }[] = [];
  const key = 'fixture-issued-key-0123456789';
  const server = createServer(async (req, res) => {
    const text = await body(req);
    seen.push({ method: req.method!, url: req.url!, body: text.includes(key) ? '<key>' : text, profile: req.headers['x-pf-profile'] as string | undefined });
    const json = (value: unknown): void => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/config/reload') return json({ outcomes: [{ key: 'server', status: 'pending-restart' }] });
    if (req.url === '/profiles/default/verify-key') return json({ profile: 'default', user: 'usr_fixture1' });
    if (req.url === '/profiles') return json({ outcomes: [{ key: 'api_key', status: 'applied' }] });
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });

  const result = await bindHubKey({ config, socket, env: { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME },
    server: 'http://localhost:8420', userId: 'usr_fixture1', apiKey: key });
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), ['POST /config/reload', 'POST /config/reload', 'POST /profiles/default/verify-key', 'POST /profiles']);
  assert.equal(seen.every((r) => r.profile === undefined), true, 'the Host face: no Cell stamp');
  assert.equal(seen[2]!.body, '<key>');
  const text = readFileSync(config, 'utf8');
  assert.match(text, /^server = "http:\/\/localhost:8420"$/m);
  assert.match(text, /^user_id = "usr_fixture1"$/m);
  assert.match(text, new RegExp(`^api_key = "${key}"$`, 'm'));
  assert.deepEqual({ ...result, path: result.path === config }, { profile: 'default', path: true, hub_user: 'usr_fixture1', status: 'applied',
    detail: undefined, outcomes: [{ key: 'api_key', status: 'applied' }] });
  assert.equal(JSON.stringify(result).includes(key), false);
});
