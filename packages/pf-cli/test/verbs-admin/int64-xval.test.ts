// int64-xval.test.ts — the int64 flags against the Go pf (polyforge#286 dev.29 T0FIX item 5; F1 §4): Go's
// `pf msg list --after/--before` and `pf msg ack --seq` are flag.Int64 (and `--limit` a 64-bit flag.Int), each
// forwarded to the AIHub as typed. The Go pf is cli.Run inside B2's conformance/go/b2configxval (built per run with
// GOWORK=off and B2's webui overlay); the TS pf is a bin/pf child (scripts/build.mjs). Both run as child
// processes with one sealed environment (temp HOME/XDG/data dir, PATH, the fake station's socket) against one fake
// station on a unix socket — GET /profiles answers the default Cell, /aihub/<path> a canned AIHub — and must
// answer every vector alike: the exit code, stdout, stderr and the requests the station saw, byte for byte. The
// vectors sit on the edges a JS number cannot hold: 2^53 - 1, 2^53, 2^53 + 1, the int64 maximum and minimum,
// one past each (Go's "value out of range" refusal) and the 0x / underscore spellings ParseInt(s, 0, 64) takes.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const repoRoot = resolve(pkg, '..', '..');
const T = { timeout: 300_000 };
const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;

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
let goTool = '';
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
  if (!goBin) return;
  const dir = tmp('t0fix-i64-bin-');
  const stub = join(dir, 'embed_stub.go');
  writeFileSync(stub, 'package webui\n\nimport (\n\t"io/fs"\n\t"testing/fstest"\n)\n\n// Dist is the cross-test build\'s stand-in for the embedded console.\nfunc Dist() (fs.FS, error) {\n\treturn fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("stub")}}, nil\n}\n');
  writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ Replace: { [resolve(repoRoot, 'webui', 'embed.go')]: stub } }));
  goTool = join(dir, 'b2configxval');
  const g = spawnSync('go', ['build', '-overlay', join(dir, 'overlay.json'), '-o', goTool, './conformance/go/b2configxval'], {
    cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8',
  });
  assert.equal(g.status, 0, `go build b2configxval: ${g.stderr}`);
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

/** The Go pf: cli.Run in the b2configxval process (its "pf" op answers %q-quoted streams). */
async function goPf(args: string[]): Promise<Ran> {
  seen = [];
  const r = await child(goTool, [], JSON.stringify([{ op: 'pf', args, stdin: '' }]));
  assert.equal(r.code, 0, `b2configxval: ${r.stderr}`);
  const [a] = JSON.parse(r.stdout) as { code: number; stdout: string; stderr: string }[];
  return { code: a!.code, stdout: JSON.parse(a!.stdout) as string, stderr: JSON.parse(a!.stderr) as string, requests: seen };
}

/** The TS pf: bin/pf as a child. */
async function tsPfRun(args: string[]): Promise<Ran> {
  seen = [];
  const r = await child(process.execPath, [tsPf, ...args], '');
  return { ...r, requests: seen };
}

const P53 = 2n ** 53n;
const MAX = 2n ** 63n - 1n;
const MIN = -(2n ** 63n);
const EDGES = [P53 - 1n, P53, P53 + 1n, MAX, MAX + 1n, MIN, MIN - 1n].map(String);
const SPELLINGS = ['0x7fffffffffffffff', '0x8000000000000000', '9_007_199_254_740_993', '-0x8000000000000000'];

/** The vectors: every edge on every int64 flag, the spellings, and the 64-bit --limit forwarded as typed. */
function vectors(): string[][] {
  const out: string[][] = [];
  for (const v of [...EDGES, ...SPELLINGS]) {
    out.push(['msg', 'list', '--conversation', 'c1', '--before', v]);
    out.push(['msg', 'list', '--conversation', 'c1', '--after=' + v]);
    out.push(['msg', 'ack', 'c1', '--seq', v]);
  }
  for (const v of [String(P53 + 1n), String(MAX), String(MAX + 1n)]) out.push(['msg', 'list', '--conversation', 'c1', '--limit', v]);
  out.push(['msg', 'ack', 'c1']); // no --seq: the newest is read with before=MaxInt64 first
  return out;
}

test('int64 flags: the TS pf forwards and refuses every edge value exactly as the Go pf (msg list --after/--before/--limit, msg ack --seq)', { ...T, skip: !goBin && 'go is not on PATH' }, async () => {
  const vs = vectors();
  let diffs = 0;
  const report: string[] = [];
  for (const args of vs) {
    const g = await goPf(args);
    const t = await tsPfRun(args);
    try {
      assert.deepEqual(t, g);
    } catch {
      diffs++;
      if (report.length < 6) report.push(`pf ${args.join(' ')}\n  go: ${JSON.stringify(g)}\n  ts: ${JSON.stringify(t)}`);
    }
  }
  console.log(`int64 vectors: ${vs.length}, ${diffs} differ`);
  assert.equal(diffs, 0, report.join('\n'));
});

test('int64 flags: the exact value reaches the wire (2^53 + 1 and the int64 maximum are not rounded)', { ...T, skip: !goBin && 'go is not on PATH' }, async () => {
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
