// int64-xval.test.ts — the int64 flags against the Go pf (polyforge#286 dev.29 T0FIX item 5; F1 §4): Go's
// `pf msg list --after/--before` and `pf msg ack --seq` are flag.Int64 (and `--limit` a 64-bit flag.Int), each
// forwarded to the AIHub as typed. The Go pf's answers (cli.Run in conformance/go/b2configxval, run as a child
// against this file's fake station) are frozen in conformance/tables/t0fix-int64-xval-vectors.json from that tool
// at 4592eaea (the tool is deleted with the Go pf). The TS pf is a bin/pf child (scripts/build.mjs) with one sealed
// environment (temp HOME/XDG/data dir, PATH, the fake station's socket) against one fake station on a unix socket —
// GET /profiles answers the default Cell, /aihub/<path> a canned AIHub — and must answer every vector as Go did:
// the exit code, stdout, stderr and the requests the station saw, byte for byte. The
// vectors sit on the edges a JS number cannot hold: 2^53 - 1, 2^53, 2^53 + 1, the int64 maximum and minimum,
// one past each (Go's "value out of range" refusal) and the 0x / underscore spellings ParseInt(s, 0, 64) takes.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const repoRoot = resolve(pkg, '..', '..');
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

/**
 * The vectors (every int64 edge — 2^53 - 1, 2^53, 2^53 + 1, the maximum and minimum and one past each — and the 0x /
 * underscore spellings on --before, --after= and --seq; 2^53 + 1, the maximum and one past it on --limit; `msg ack`
 * without --seq, which reads the newest with before=MaxInt64 first), each with the Go pf's answer.
 */
const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 't0fix-int64-xval-vectors.json'), 'utf8')) as { vectors: { argv: string[]; go: Ran }[] };

test('int64 flags: the TS pf forwards and refuses every edge value exactly as the Go pf did (msg list --after/--before/--limit, msg ack --seq)', T, async () => {
  let diffs = 0;
  const report: string[] = [];
  for (const { argv, go } of table.vectors) {
    const t = await tsPfRun(argv);
    try {
      assert.deepEqual(t, go);
    } catch {
      diffs++;
      if (report.length < 6) report.push(`pf ${argv.join(' ')}\n  go: ${JSON.stringify(go)}\n  ts: ${JSON.stringify(t)}`);
    }
  }
  console.log(`int64 vectors: ${table.vectors.length}, ${diffs} differ`);
  assert.equal(diffs, 0, report.join('\n'));
});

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
