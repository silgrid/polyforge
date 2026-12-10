// TEST DOUBLE of stage 0 for the launcher's own tests (copied into a temporary image beside its bootloader wrapper). It
// implements only the parts of boot/CONTRACT.md that stage 1 sees: first-boot seed install, the seed offer, starting
// stage 1 with the §I1.8 environment and an fd 3 socketpair, the switch on exit 75 (X2–X8: pending → trial → READY +
// stable → commit with COMMITTED, or roll back and start `from` in rollback mode), REASON notes, a crash restart,
// SIGTERM, boot-state.json's state/running/lastOutcome, and forwarding other subcommands to stage 1's cli.mjs. No
// signatures, tree digests, crash-loop policy or fallback: those are stage 0's own tests (boot/*.test.mjs). The
// real bootloader runs against the launcher in two-stage.test.mjs.
// Knobs: STAGE0_STABLE_MS (commit stability, default 300).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Stage 1 is started under umask 077, as images before boot/CONTRACT.md 附录 G start it: it must set its own.
process.umask(0o077);
const bootstrap = dirname(fileURLToPath(import.meta.url));
const seedDir = join(bootstrap, 'seed');
const state = process.env.PF_STATION_STATE;
const C = join(state, 'components');
const RELEASES = join(C, 'releases');
const stableMs = Number(process.env.STAGE0_STABLE_MS ?? 300);
const at = name => join(C, `${name}.json`);
const log = (event, fields = {}) => process.stderr.write(`stage0 ${event}${Object.entries(fields).map(([k, v]) => ` ${k}=${v}`).join('')}\n`);
const read = name => { try { return JSON.parse(readFileSync(at(name), 'utf8')); } catch { return undefined; } };
function write(name, value) {
  const temp = join(C, `.${name}-${randomUUID()}`);
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temp, at(name));
}
const remove = name => { try { renameSync(at(name), join(C, `.${name}-gone-${randomUUID()}`)); } catch { /* absent */ } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ref = r => r && { version: r.version, id: r.id };
const same = (a, b) => !!a && !!b && a.id === b.id;
const seedVersion = () => readFileSync(join(bootstrap, 'seed-version'), 'utf8').trim();
let boot = read('boot-state') ?? { schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], crash: null, lastOutcome: null };
const saveBoot = patch => { boot = { ...boot, ...patch }; write('boot-state', boot); };

function parts(v) { const [core, pre] = v.split('-'); return { core: core.split('.').map(Number), pre: pre?.split('.') }; }
function newer(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i];
  if (!x.pre || !y.pre) return !x.pre && !!y.pre;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    if (x.pre[i] === y.pre[i]) continue;
    const n = /^\d+$/.test(x.pre[i]) && /^\d+$/.test(y.pre[i]);
    return n ? Number(x.pre[i]) > Number(y.pre[i]) : x.pre[i] > y.pre[i];
  }
  return x.pre.length > y.pre.length;
}

function installSeed() {
  const id = randomUUID();
  cpSync(seedDir, join(RELEASES, id), { recursive: true, dereference: true });
  return { version: seedVersion(), id };
}

const launcherOf = r => {
  const own = join(RELEASES, r.id, 'station/launcher');
  return existsSync(join(own, 'supervise.mjs')) ? { dir: own, foster: false } : { dir: join(seedDir, 'station/launcher'), foster: true };
};

function stage1Env(r, mode, { transition = '', seed } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PF_BOOT_')));
  const base = (() => { try { return JSON.parse(readFileSync(join(bootstrap, 'base.json'), 'utf8')); } catch { return { level: 1, version: 'test' }; } })();
  return { ...env, PF_BOOT_ABI: '1', PF_STATION_LAUNCHER: 'm1', PF_BOOT_MODE: mode, PF_BOOT_RELEASE: r.id,
    PF_BOOT_RELEASE_DIR: join(RELEASES, r.id), PF_BOOT_VERSION: r.version, PF_BOOT_FOSTER: launcherOf(r).foster ? '1' : '0',
    PF_BOOT_TRANSITION: transition, PF_BOOT_BASE_LEVEL: String(base.level), PF_BOOT_IMAGE_VERSION: base.version,
    PF_BOOT_STATE_DIR: C, ...(seed && { PF_BOOT_SEED_RELEASE: seed.id, PF_BOOT_SEED_VERSION: seed.version }) };
}

let running;
let stopping = false;

function start(r, mode, opts = {}) {
  const env = { ...stage1Env(r, mode, opts), PF_BOOT_FD: '3' };
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(launcherOf(r).dir, 'supervise.mjs')],
    { cwd: join(RELEASES, r.id), env, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
  const c = { r, mode, transition: opts.transition || null, proc, ready: false, fail: null, lines: [], spawnedAt: Date.now(), maxGap: 0 };
  c.exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  c.readyOnce = new Promise(resolve => { c.onReady = resolve; });
  let rest = '';
  proc.stdio[3].on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const now = Date.now();
      if (!c.lines.length) log('first-line', { id: r.id, ms: now - c.spawnedAt });
      else c.maxGap = Math.max(c.maxGap, now - c.lastLine);
      c.lastLine = now;
      c.lines.push(line);
      if (line === 'READY' && !c.ready) { c.ready = true; log('ready', { id: r.id }); saveBoot({ state: 'running', running: { ...boot.running, ready: true } }); c.onReady(); }
      else if (line.startsWith('FAIL ')) { c.fail = line.slice(5); log('fail', { code: c.fail }); }
      else if (line.startsWith('REASON ')) {
        const code = line.slice(7);
        if (c.transition && boot.lastOutcome?.transition === c.transition) {
          saveBoot({ lastOutcome: { ...boot.lastOutcome, notes: [...new Set([...(boot.lastOutcome.notes ?? []), code])] } });
        }
      }
    }
  });
  proc.stdio[3].on('error', () => {});
  log('start', { id: r.id, version: r.version, mode, foster: env.PF_BOOT_FOSTER });
  saveBoot({ state: mode === 'normal' || mode === 'rollback' ? 'starting' : 'trial', running: { id: r.id, version: r.version, mode,
    foster: env.PF_BOOT_FOSTER === '1', pid: proc.pid, ready: false, transition: c.transition } });
  running = c;
  return c;
}

async function stopGroup(c, ms = 20000) {
  try { process.kill(-c.proc.pid, 'SIGTERM'); } catch { /* gone */ }
  const end = Date.now() + ms;
  for (;;) {
    try { process.kill(-c.proc.pid, 0); } catch { break; }
    if (Date.now() > end) { try { process.kill(-c.proc.pid, 'SIGKILL'); } catch { /* gone */ } await sleep(100); break; }
    await sleep(50);
  }
  await c.exited;
}

async function waitGroupGone(c) {
  for (let i = 0; i < 400; i++) {
    try { process.kill(-c.proc.pid, 0); } catch { return; }
    await sleep(50);
  }
  try { process.kill(-c.proc.pid, 'SIGKILL'); } catch { /* gone */ }
}

function outcome(t, kind, reason = null) {
  saveBoot({ lastOutcome: { transition: t.id, kind: t.kind, outcome: kind, from: ref(t.from), to: ref(t.to), reason, notes: [],
    at: new Date().toISOString() } });
}

function rejectSeed(t) {
  if (t.kind === 'seed') saveBoot({ seedRejected: [...boot.seedRejected, t.to.version], seedCandidate: null });
}

// X2–X8 for a requested transition `t` while nothing runs. Resolves with the child left running.
async function switchTo(t) {
  const sel = read('selection');
  log('switch', { transition: t.id, kind: t.kind, to: t.to.id });
  const reject = reason => {
    write('selection', { ...sel, pending: null });
    write('transition', { ...t, phase: 'rejected', reason, updatedAt: new Date().toISOString() });
    outcome(t, 'rejected', reason);
    rejectSeed(t);
    log('transition-rejected', { reason });
    return start(t.from, 'rollback', { transition: t.id });
  };
  if ((t.kind === 'upgrade' || t.kind === 'seed') && !newer(t.to.version, t.from.version)) return reject('version-not-newer');
  if (t.kind === 'revert' && !same(t.to, sel.previous)) return reject('revert-target-invalid');
  if (!existsSync(join(RELEASES, t.to.id))) return reject('release-missing');
  write('selection', { ...sel, pending: ref(t.to) });
  const trial = { ...t, phase: 'trial', trialStartedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  write('transition', trial);
  const c = start(t.to, { upgrade: 'trial', seed: 'trial', revert: 'revert' }[t.kind], { transition: t.id });
  const first = await Promise.race([c.exited.then(e => ({ exit: e })), c.readyOnce.then(() => ({ ready: true }))]);
  let failure;
  if (first.exit) failure = c.fail ?? 'trial-exit';
  else {
    const steady = await Promise.race([c.exited.then(e => ({ exit: e })), sleep(stableMs).then(() => ({ steady: true }))]);
    if (steady.exit || c.fail) failure = c.fail ?? 'trial-exit';
  }
  if (stopping && !failure) failure = 'trial-interrupted';
  if (failure) {
    await stopGroup(c);
    write('selection', { ...sel, pending: null });
    write('transition', { ...trial, phase: 'rolled-back', reason: failure, updatedAt: new Date().toISOString() });
    outcome(t, 'rolled-back', failure);
    rejectSeed(t);
    log('trial-rollback', { transition: t.id, reason: failure });
    if (stopping) return null;
    return start(t.from, 'rollback', { transition: t.id });
  }
  const revert = t.kind === 'revert';
  write('selection', { current: ref(t.to), previous: revert ? null : ref(t.from), pending: null });
  write('transition', { ...trial, phase: 'committed', updatedAt: new Date().toISOString() });
  outcome(t, revert ? 'reverted' : 'upgraded');
  if (t.kind === 'seed') saveBoot({ seedCandidate: null });
  saveBoot({ state: 'running' });
  c.proc.stdio[3].write(`COMMITTED ${t.id}\n`);
  log('trial-commit', { transition: t.id });
  return c;
}

function decide() {
  const sel = read('selection');
  const t = read('transition');
  if (t) {
    if (t.phase === 'requested' && same(t.from, sel.current)) return { switch: t };
    if (t.phase === 'trial' && same(sel.current, t.to)) { write('transition', { ...t, phase: 'committed' }); return { r: t.to, mode: 'normal', transition: t.id }; }
    if (t.phase === 'trial') {
      write('selection', { ...sel, pending: null });
      write('transition', { ...t, phase: 'rolled-back', reason: 'trial-interrupted' });
      outcome(t, 'rolled-back', 'trial-interrupted');
      return { r: t.from, mode: 'rollback', transition: t.id };
    }
    if (t.phase === 'committed') return { r: t.to, mode: 'normal', transition: t.id };
    if (['rolled-back', 'rejected'].includes(t.phase)) return { r: t.from, mode: 'rollback', transition: t.id };
  }
  if (sel.pending) write('selection', { ...sel, pending: null });
  let seed;
  if (!t && newer(seedVersion(), sel.current.version) && !boot.seedRejected.includes(seedVersion())) {
    seed = boot.seedCandidate?.version === seedVersion() && existsSync(join(RELEASES, boot.seedCandidate.id)) ? boot.seedCandidate : installSeed();
    saveBoot({ seedCandidate: seed });
    log('seed-offer', { id: seed.id, version: seed.version });
  }
  return { r: read('selection').current, mode: 'normal', seed };
}

async function main() {
  mkdirSync(RELEASES, { recursive: true, mode: 0o700 });
  if (!read('selection')) {
    const seed = installSeed();
    write('selection', { current: seed, previous: null, pending: null });
    log('seed-install', { id: seed.id });
  }
  saveBoot({ state: 'starting' });
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  for (;;) {
    let c;
    const d = decide();
    if (d.switch) c = await switchTo(d.switch);
    else c = start(d.r, d.mode, { transition: d.transition, seed: d.seed });
    while (c) {
      const { code, signal } = await c.exited;
      log('exit', { id: c.r.id, code, signal, gap: c.maxGap });
      await waitGroupGone(c);
      if (stopping) return;
      const t = read('transition');
      if (code === 75 && t?.phase === 'requested' && same(t.from, c.r)) { c = await switchTo(t); continue; }
      await sleep(300);
      c = null;
    }
    if (stopping) return;
  }
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  saveBoot({ state: 'stopping' });
  const c = running;
  if (c) await stopGroup(c, 30000);
  const t = read('transition');
  const sel = read('selection');
  if (t?.phase === 'trial' && !same(sel.current, t.to)) {
    write('selection', { ...sel, pending: null });
    write('transition', { ...t, phase: 'rolled-back', reason: 'trial-interrupted' });
    outcome(t, 'rolled-back', 'trial-interrupted');
  }
  saveBoot({ state: 'stopped', running: null });
  log('shutdown');
  process.exit(0);
}

function forward(argv) {
  const sel = read('selection');
  const target = boot.state && boot.state !== 'stopped' && boot.running ? boot.running : sel?.current;
  const env = stage1Env(target, 'cli', { transition: '' });
  process.execve(process.execPath, [process.execPath, '--disable-warning=ExperimentalWarning', join(launcherOf(target).dir, 'cli.mjs'), ...argv], env);
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'boot') await main();
else forward([command, ...rest]);
