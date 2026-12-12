// coldstart.ts — G7 for `pf step` (polyforge#286 dev.29 C6): wall time of
// one `pf step handoff --status done --body -` the station refuses
// DAEMON-403 (a step-token call), per process start, interleaved round by
// round (C0's test/kernel/bench/coldstart.ts method). Two bundles:
//   baseline — this tree's kernel with C0's measurement-only step probe as
//              src/verbs/step and no other verb module (C0's 40.0 ms row);
//   c6       — the package as is (the real step verb, and watch).
// Each with and without NODE_COMPILE_CACHE (G7 ruling (a): the station sets
// it). Also the builtin modules the real step run loaded
// (process.moduleLoadList, NativeModule entries).
//   node --conditions=source test/verbs-step/bench/coldstart.ts <out.json> [rounds]

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** C0's step probe (test/kernel/bench/coldstart.ts STEP_PROBE), verbatim. */
const STEP_PROBE = `import type { Verb } from '../../kernel/index.ts';
import { callEngine } from '../../transport/index.ts';
const step: Verb = {
  usage: 'pf step handoff',
  setup() {},
  async run(cli, _fs, args) {
    if (args[0] !== 'handoff') throw new Error('step: probe knows handoff only');
    const body = cli.stdin.readAll().toString('utf8');
    const raw = await callEngine(await cli.engine(), 'POST', '/step/call', { body: { verb: 'handoff', args: { status: 'done', body } } });
    cli.stdout.write(raw.toString() + '\\n');
  },
};
export const verbs: Record<string, Verb> = { step };
`;

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..', '..');
const out = process.argv[2]!;
const ROUNDS = Number(process.argv[3] ?? 40);
const dir = mkdtempSync(join(os.tmpdir(), 'c6-cold-'));
const node = process.execPath;
const env0 = { PATH: process.env.PATH!, HOME: join(dir, 'home'), XDG_CONFIG_HOME: join(dir, 'xdg') };
mkdirSync(env0.HOME);
mkdirSync(env0.XDG_CONFIG_HOME);

function sh(args: string[], cwd: string): void {
  const r = spawnSync(node, args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr}`);
}

// c6: the package as is; baseline: a copy without the lane verb modules, the probe as its step
const c6 = join(dir, 'c6', 'pf');
sh([join(pkg, 'scripts', 'build.mjs'), '--outfile', c6], pkg);
const copy = join(dir, 'pkg');
cpSync(join(pkg, 'src'), join(copy, 'src'), { recursive: true });
cpSync(join(pkg, 'scripts'), join(copy, 'scripts'), { recursive: true });
cpSync(join(pkg, 'package.json'), join(copy, 'package.json'));
symlinkSync(join(pkg, '..', '..', 'node_modules'), join(dir, 'node_modules'));
rmSync(join(copy, 'src', 'verbs'), { recursive: true, force: true });
mkdirSync(join(copy, 'src', 'verbs', 'step'), { recursive: true });
writeFileSync(join(copy, 'src', 'verbs', 'step', 'index.ts'), STEP_PROBE);
const base = join(dir, 'baseline', 'pf');
sh([join(copy, 'scripts', 'build.mjs'), '--outfile', base], copy);

// the station: every request refused DAEMON-403 (an unknown step token)
const sock = join(dir, 'station.sock');
let calls = 0;
const station = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    calls++;
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end('{"code":"DAEMON-403","detail":"the step token is unknown or its dispatch has ended"}');
  });
});
await new Promise<void>((r) => station.listen(sock, r));

const stepEnv = { ...env0, PF_WI_ID: 'wi_bench', PF_DAEMON_ID: 'd_bench', PF_DAEMON_SOCKET: sock, PF_STEP_TOKEN: 'pfst_' + 'A'.repeat(43) };
const cc = join(dir, 'compile-cache');
const refused = (c: number | null, e: string): boolean => c === 1 && e.includes('DAEMON-403');
const variants: { name: string; args: string[]; env: Record<string, string>; want?: (code: number | null, err: string) => boolean }[] = [
  { name: 'node -e 0 (floor)', args: ['-e', '0'], env: env0 },
  { name: 'baseline step handoff → 403', args: [base, 'step', 'handoff', '--status', 'done', '--body', '-'], env: stepEnv, want: refused },
  { name: 'c6 step handoff → 403', args: [c6, 'step', 'handoff', '--status', 'done', '--body', '-'], env: stepEnv, want: refused },
  { name: 'baseline step handoff → 403 + NODE_COMPILE_CACHE', args: [base, 'step', 'handoff', '--status', 'done', '--body', '-'], env: { ...stepEnv, NODE_COMPILE_CACHE: cc + '-b' }, want: refused },
  { name: 'c6 step handoff → 403 + NODE_COMPILE_CACHE', args: [c6, 'step', 'handoff', '--status', 'done', '--body', '-'], env: { ...stepEnv, NODE_COMPILE_CACHE: cc + '-c' }, want: refused },
];

function once(v: (typeof variants)[number]): Promise<{ ms: number; ok: boolean; err: string }> {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const p = spawn(node, v.args, { env: v.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    p.stdout.resume();
    p.stdin.on('error', () => {});
    p.stdin.end('### Conclusion\n\nbench\n');
    p.on('exit', (code) => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, ok: v.want ? v.want(code, err) : true, err }));
  });
}

/** The builtins one real `pf step handoff` run loads (async: the station answers from this loop). */
function stepBuiltins(): Promise<string[]> {
  const code = `process.argv=[process.argv[0], ${JSON.stringify(c6)}, 'step', 'handoff', '--status', 'done', '--body', '-']; process.on('exit', () => process.stderr.write('\\n' + JSON.stringify(process.moduleLoadList.filter((m) => m.startsWith('NativeModule '))))); await import(${JSON.stringify('file://' + c6)});`;
  return new Promise((resolve) => {
    const p = spawn(node, ['--input-type=module', '-e', code], { env: stepEnv, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    p.stdin.end('x\n');
    p.on('exit', () => resolve(JSON.parse(err.trim().split('\n').pop()!) as string[]));
  });
}

const samples = new Map<string, number[]>(variants.map((v) => [v.name, []]));
const bad: string[] = [];
const load0 = os.loadavg();
let loaded: string[] = [];
try {
  for (const v of variants) for (let i = 0; i < 3; i++) await once(v);
  for (let r = 0; r < ROUNDS; r++) {
    for (const v of variants) {
      const res = await once(v);
      if (!res.ok) bad.push(`${v.name}: ${res.err.trim()}`);
      samples.get(v.name)!.push(res.ms);
    }
  }
  loaded = await stepBuiltins();
} finally {
  station.close();
}
const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
};
const rows = variants.map((v) => {
  const xs = samples.get(v.name)!;
  return { variant: v.name, n: xs.length, min: q(xs, 0), p50: q(xs, 0.5), p90: q(xs, 0.9), max: q(xs, 1) };
});
const p50 = (name: string) => rows.find((r) => r.variant === name)!.p50;
const result = {
  node: process.version, cpus: os.cpus().length, loadavg_start: load0, loadavg_end: os.loadavg(), rounds: ROUNDS,
  bundle_bytes: { baseline: statSync(base).size, c6: statSync(c6).size },
  rows,
  delta_p50_ms: {
    plain: Math.round((p50('c6 step handoff → 403') - p50('baseline step handoff → 403')) * 10) / 10,
    compile_cache: Math.round((p50('c6 step handoff → 403 + NODE_COMPILE_CACHE') - p50('baseline step handoff → 403 + NODE_COMPILE_CACHE')) * 10) / 10,
  },
  bad: bad.slice(0, 5), bad_count: bad.length, station_calls: calls,
  step_builtins: loaded,
  http_loaded: loaded.filter((m) => /^NativeModule (_?http|https|_http_)/.test(m)),
};
writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
for (const r of rows) console.log(`${r.variant.padEnd(52)} p50 ${String(r.p50).padStart(6)} ms  p90 ${String(r.p90).padStart(6)}  min ${String(r.min).padStart(6)}  max ${String(r.max).padStart(6)}`);
console.log(`delta p50: ${JSON.stringify(result.delta_p50_ms)}; bundles ${JSON.stringify(result.bundle_bytes)}; bad=${bad.length}; builtins=${loaded.length}; http=${JSON.stringify(result.http_loaded)}; loadavg ${load0.map((x) => x.toFixed(1))} → ${os.loadavg().map((x) => x.toFixed(1))}`);
rmSync(dir, { recursive: true, force: true });
