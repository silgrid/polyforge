// coldstart.ts — G7 for the kernel: wall time of `pf --json version` and of
// one DAEMON-403 round trip (a step-token call the station refuses) per
// process start, interleaved round by round (A1 spike/bench/coldstart.ts's
// method). Builds two bundles into a scratch dir with scripts/build.mjs:
// the package as is, and a copy carrying STEP_PROBE as src/verbs/step (a
// measurement-only `pf step handoff`: the A1 spike's POST /step/call with
// the step token — C6's real verb is not landed yet).
// Also: the builtin modules the version run loaded (process.moduleLoadList).
//   node --conditions=source test/kernel/bench/coldstart.ts <out.json> [rounds]

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const dir = mkdtempSync(join(os.tmpdir(), 'c0-cold-'));
const node = process.execPath;
const env0 = { PATH: process.env.PATH!, HOME: join(dir, 'home'), XDG_CONFIG_HOME: join(dir, 'xdg') };
mkdirSync(env0.HOME);
mkdirSync(env0.XDG_CONFIG_HOME);

function sh(args: string[], cwd: string): string {
  const r = spawnSync(node, args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// the package bundle, and a copy with the step probe (at the repo's apps/pf depth, so the build's
// relative reach into tools/ resolves inside the scratch tree)
const plain = join(dir, 'plain', 'pf');
sh([join(pkg, 'scripts', 'build.mjs'), '--outfile', plain], pkg);
const copy = join(dir, 'apps', 'pf');
cpSync(join(pkg, 'src'), join(copy, 'src'), { recursive: true });
cpSync(join(pkg, 'scripts'), join(copy, 'scripts'), { recursive: true });
cpSync(join(pkg, 'package.json'), join(copy, 'package.json'));
// scripts/build.mjs reaches the repo's tools/ for the bundled third parties' alias and banner
mkdirSync(join(dir, 'tools'), { recursive: true });
cpSync(join(pkg, '..', '..', 'tools', 'third-party.mjs'), join(dir, 'tools', 'third-party.mjs'));
symlinkSync(join(pkg, '..', '..', 'node_modules'), join(dir, 'node_modules'));
mkdirSync(join(copy, 'src', 'verbs', 'step'), { recursive: true });
writeFileSync(join(copy, 'src', 'verbs', 'step', 'index.ts'), STEP_PROBE);
const probe = join(dir, 'probe', 'pf');
sh([join(copy, 'scripts', 'build.mjs'), '--outfile', probe], copy);

// the station: every request refused DAEMON-403 (an unknown step token)
const sock = join(dir, 'station.sock');
const station = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end('{"code":"DAEMON-403","detail":"the step token is unknown or its dispatch has ended"}');
  });
});
await new Promise<void>((r) => station.listen(sock, r));

const stepEnv = { ...env0, PF_WI_ID: 'wi_bench', PF_DAEMON_ID: 'd_bench', PF_DAEMON_SOCKET: sock, PF_STEP_TOKEN: 'pfst_' + 'A'.repeat(43) };
const cc = join(dir, 'compile-cache');
const variants: { name: string; args: string[]; env: Record<string, string>; want?: (code: number | null, err: string, out: string) => boolean }[] = [
  { name: 'node -e 0 (floor)', args: ['-e', '0'], env: env0 },
  { name: 'pf --json version', args: [plain, '--json', 'version'], env: env0, want: (c, _e, o) => c === 0 && o.startsWith('{"version"') },
  { name: 'pf --json version + NODE_COMPILE_CACHE', args: [plain, '--json', 'version'], env: { ...env0, NODE_COMPILE_CACHE: cc + '-v' }, want: (c) => c === 0 },
  { name: 'pf step handoff → DAEMON-403', args: [probe, 'step', 'handoff'], env: stepEnv, want: (c, e) => c === 1 && e.includes('DAEMON-403') },
  { name: 'pf step handoff → DAEMON-403 + NODE_COMPILE_CACHE', args: [probe, 'step', 'handoff'], env: { ...stepEnv, NODE_COMPILE_CACHE: cc + '-s' }, want: (c, e) => c === 1 && e.includes('DAEMON-403') },
];

function once(v: (typeof variants)[number]): Promise<{ ms: number; ok: boolean; err: string }> {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const p = spawn(node, v.args, { env: v.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    let o = '';
    p.stderr.on('data', (c) => (err += c));
    p.stdout.on('data', (c) => (o += c));
    p.stdin.on('error', () => {});
    p.stdin.end('### Conclusion\n\nbench\n');
    p.on('exit', (code) => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, ok: v.want ? v.want(code, err, o) : true, err }));
  });
}

const samples = new Map<string, number[]>(variants.map((v) => [v.name, []]));
const bad: string[] = [];
const load0 = os.loadavg();
try {
  for (const v of variants) for (let i = 0; i < 3; i++) await once(v);
  for (let r = 0; r < ROUNDS; r++) {
    for (const v of variants) {
      const res = await once(v);
      if (!res.ok) bad.push(`${v.name}: ${res.err.trim()}`);
      samples.get(v.name)!.push(res.ms);
    }
  }
} finally {
  station.close();
}
// the builtins a version run loads
const ll = spawnSync(node, ['--input-type=module', '-e', `process.argv=[process.argv[0], ${JSON.stringify(plain)}, '--json', 'version']; await import(${JSON.stringify('file://' + plain)}); process.on('exit', () => process.stderr.write('\\n' + JSON.stringify(process.moduleLoadList.filter((m) => m.startsWith('NativeModule ')))))`], { env: env0, encoding: 'utf8' });
const loaded = JSON.parse(ll.stderr.trim().split('\n').pop()!) as string[];
const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
};
const rows = variants.map((v) => {
  const xs = samples.get(v.name)!;
  return { variant: v.name, n: xs.length, min: q(xs, 0), p50: q(xs, 0.5), p90: q(xs, 0.9), max: q(xs, 1) };
});
const result = {
  node: process.version, cpus: os.cpus().length, loadavg_start: load0, loadavg_end: os.loadavg(), rounds: ROUNDS,
  bundle_bytes: { plain: statSync(plain).size, with_step_probe: statSync(probe).size },
  rows, bad: bad.slice(0, 5), bad_count: bad.length,
  http_loaded: loaded.filter((m) => /^NativeModule (_?http|https|_http_)/.test(m)),
  builtins_loaded_by_version: loaded.length,
  crypto_loaded: loaded.includes('NativeModule crypto'),
};
writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
for (const r of rows) console.log(`${r.variant.padEnd(52)} p50 ${String(r.p50).padStart(6)} ms  p90 ${String(r.p90).padStart(6)}  min ${String(r.min).padStart(6)}  max ${String(r.max).padStart(6)}`);
console.log(`bundle ${result.bundle_bytes.plain} B; bad=${bad.length}; http loaded=${JSON.stringify(result.http_loaded)}; loadavg ${load0.map((x) => x.toFixed(1))} → ${os.loadavg().map((x) => x.toFixed(1))}`);
rmSync(dir, { recursive: true, force: true });
