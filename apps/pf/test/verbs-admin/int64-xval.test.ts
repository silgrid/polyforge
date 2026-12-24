// The int64 flags of `pf msg list` (--after, --before, --limit) and `pf msg ack --seq` through a built bin/pf against a
// fake station on a unix socket: a value a JS number cannot hold reaches the AIHub as typed. The spellings and the
// range refusal are kernel/flag.test.ts's vectors.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const T = { timeout: 300_000 };

const made: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};

const root = tmp('t0fix-i64-');
const socket = join(root, 'data', 'station.sock');
/** The one sealed environment both pf processes get (nothing inherited from process.env but PATH). */
const env: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'xdg'),
  POLYFORGE_DATA_DIR: join(root, 'data'),
  PF_DAEMON_SOCKET: socket,
  TMPDIR: tmpdir(),
};
for (const d of [env.HOME!, env.XDG_CONFIG_HOME!, env.POLYFORGE_DATA_DIR!]) mkdirSync(d, { recursive: true });

/** Every request the fake station saw: `METHOD url body`. */
let seen: string[] = [];
let station: Server | null = null;
let tsPf = '';

before(async () => {
  station = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      seen.push(`${req.method} ${url} ${Buffer.concat(chunks).toString('utf8')}`);
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url === '/profiles') return void res.end('{"profiles":[],"index":[]}');
      if (req.method === 'GET' && url.startsWith('/aihub/api/v1/conversations/')) return void res.end('{"messages":[],"last_seq":7}');
      if (req.method === 'POST' && url === '/aihub/api/v1/messages/ack') return void res.end('{"ok":true}');
      res.statusCode = 404;
      res.end('{"code":"DAEMON-404","detail":"no such route"}');
    });
  });
  await new Promise<void>((r) => station!.listen(socket, r));
  const dir = tmp('t0fix-i64-bin-');
  tsPf = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', tsPf], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, `build bin/pf: ${b.stderr}`);
});

after(async () => {
  if (station) await new Promise<void>((r) => station!.close(() => r()));
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
  requests: string[];
}

/** A child process's answer (async: the fake station answers on this process's event loop). */
function child(cmd: string, args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const c = spawn(cmd, args, { env, cwd: env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    c.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
    c.on('error', reject);
    c.on('close', (code) => resolveRun({ code: code ?? -1, stdout, stderr }));
    c.stdin.end(input);
  });
}

/** The TS pf: bin/pf as a child. */
async function tsPfRun(args: string[]): Promise<Ran> {
  seen = [];
  const r = await child(process.execPath, [tsPf, ...args], '');
  return { ...r, requests: seen };
}

const P53 = 2n ** 53n;
const MAX = 2n ** 63n - 1n;

test('int64 flags: the exact value reaches the wire (2^53 + 1 and the int64 maximum are not rounded)', T, async () => {
  const list = await tsPfRun(['msg', 'list', '--conversation', 'c1', '--before', String(MAX), '--after', String(P53 + 1n), '--limit', String(MAX)]);
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.requests.includes(`GET /aihub/api/v1/conversations/c1/messages?after=9007199254740993&before=9223372036854775807&limit=9223372036854775807 `), list.requests.join('\n'));
  const ack = await tsPfRun(['msg', 'ack', 'c1', '--seq', String(MAX)]);
  assert.equal(ack.code, 0, ack.stderr);
  assert.ok(ack.requests.includes('POST /aihub/api/v1/messages/ack {"conversation_id":"c1","seq":9223372036854775807}'), ack.requests.join('\n'));
  assert.equal(ack.stdout, 'acknowledged c1 through seq 9223372036854775807\n');
  const range = await tsPfRun(['msg', 'list', '--conversation', 'c1', '--before', String(MAX + 1n)]);
  assert.equal(range.code, 1);
  assert.ok(range.stderr.includes('invalid value "9223372036854775808" for flag -before: value out of range\n'), range.stderr);
  assert.deepEqual(range.requests, []);
});
