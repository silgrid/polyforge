#!/usr/bin/env node
// Stage 0 of the two-stage launcher (boot/CONTRACT.md, ABI 1), installed in the image as
// /opt/polyforge/bootstrap/bundle.mjs. It knows the image key, the pointer files on the state volume, a release's
// signature and tree digests, and stage 1's process and fd-3 health lines; nothing about AIHub, tailscaled or ports.
// Zero dependencies (Node 24 stdlib). Section numbers (§…) refer to CONTRACT.md.
// Test knobs (not frozen, never set in images): PF_BOOT_TEST_SCALE (multiplies every duration), PF_BOOT_TEST_WARP_FD
// (lines "<ms>" move the clock forward), PF_BOOT_TEST_TRACE (file: durable-write steps), PF_BOOT_TEST_CRASH_AT (SIGKILL
// itself at that write step), PF_BOOT_TEST_FAIL_AT (a write fails at the first step with that label).
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, cpSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const bootstrap = dirname(self);
const seedDir = join(bootstrap, 'seed');
const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];
const scale = Number(process.env.PF_BOOT_TEST_SCALE) > 0 ? Number(process.env.PF_BOOT_TEST_SCALE) : 1;
const T = Object.fromEntries(Object.entries({ watchdog: 60, readyCap: 1800, stable: 15, grace: 85, kill: 5, startup: 60,
  steady: 600, restart: 1, hold: 300, loop: 900, backoffMax: 60, settle: 1800 }).map(([k, s]) => [k, s * 1000 * scale]));
const ROOTS = { pf: 'bin', station: 'station', web: 'web', workflows: 'workflows' };
const LAUNCHER = ['supervise.mjs', 'cli.mjs', 'settle.mjs'];
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const strictVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const codePattern = /^[a-z][a-z0-9-]{0,63}$/;
const linePattern = /^[A-Z][A-Z0-9-]{0,31}( [\x21-\x7E]{1,200})?$/;
const wordPattern = /^[a-z][a-z0-9-]{0,31}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class Failure extends Error {
  constructor(code, exit = 70) { super(code); this.code = code; this.exit = exit; }
}
const fail = (code, exit) => { throw new Failure(code, exit); };

// ---- versions (runtime.mjs:39-65) ----
function versionParts(version) {
  if (typeof version !== 'string' || version.length > 128) return;
  const match = versionPattern.exec(version);
  if (!match) return;
  const prerelease = match[4]?.split('.');
  if (prerelease?.some(part => /^0\d+$/.test(part))) return;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

export function newer(latest, current) {
  const a = versionParts(latest), b = versionParts(current);
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  if (!a.prerelease || !b.prerelease) return !a.prerelease && !!b.prerelease;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const [l, r] = [a.prerelease[i], b.prerelease[i]];
    if (l === r) continue;
    const [x, y] = [/^\d+$/.test(l), /^\d+$/.test(r)];
    if (x && y) return BigInt(l) > BigInt(r);
    return x === y ? l > r : y;
  }
  return a.prerelease.length > b.prerelease.length;
}

// ---- small helpers ----
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysAre = (v, ...keys) => isObj(v) && Object.keys(v).sort().join() === keys.sort().join();
const isRef = r => keysAre(r, 'version', 'id') && !!versionParts(r.version) && uuidPattern.test(r.id);
const same = (a, b) => !!a && !!b && a.id === b.id && a.version === b.version;
const ref = r => r && { version: r.version, id: r.id };
const validSelection = s => keysAre(s, 'current', 'previous', 'pending') && isRef(s.current) &&
  (s.previous === null || isRef(s.previous)) && (s.pending === null || isRef(s.pending));

// ---- clock: monotonic and wall time share a test-only warp offset ----
let warp = 0;
const sleepers = new Set();
const mono = () => performance.now() + warp;
const iso = () => new Date(Date.now() + warp).toISOString();
const wallMs = () => Date.now() + warp;
function arm(s) {
  clearTimeout(s.timer);
  const left = s.at - mono();
  if (left <= 0) { sleepers.delete(s); s.resolve(); } else { sleepers.add(s); s.timer = setTimeout(arm, Math.min(left, 2 ** 31 - 1), s); }
}
let kick = () => {};
const nudge = () => kick();
/** Resolves after MS of (warpable) time or at the next nudge(). */
function waitAny(ms) {
  const s = { at: mono() + ms };
  return new Promise(resolve => { s.resolve = resolve; kick = resolve; arm(s); })
    .finally(() => { clearTimeout(s.timer); sleepers.delete(s); kick = () => {}; });
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
if (process.env.PF_BOOT_TEST_WARP_FD) {
  const input = new Socket({ fd: Number(process.env.PF_BOOT_TEST_WARP_FD), readable: true, writable: false });
  let rest = '';
  input.on('data', chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) { warp += Number(line) || 0; for (const s of [...sleepers]) arm(s); }
  }).on('error', () => {}).unref();
}

// ---- state volume ----
const stateDir = process.env.PF_STATION_STATE ?? '/var/lib/polyforge/station';
const C = join(stateDir, 'components');
const RELEASES = join(C, 'releases');
const at = name => join(C, name);
let logToFile = false;
let lineLogs = 0;

function log(code, fields = {}) {
  const kv = Object.entries(fields).map(([k, v]) => ` ${k}=${String(v ?? '-').replace(/[^A-Za-z0-9._:/+-]/g, '_') || '-'}`);
  const line = `${iso()} bootloader ${code}${kv.join('')}\n`;
  process.stderr.write(line);
  if (!logToFile) return;
  try {
    try { if (statSync(at('boot.log')).size >= 1 << 20) renameSync(at('boot.log'), at('boot.log.1')); } catch { /* none yet */ }
    appendFileSync(at('boot.log'), line, { mode: 0o600 });
  } catch { /* logging never stops the boot */ }
}

let steps = 0;
function trace(...what) {
  if (process.env.PF_BOOT_TEST_TRACE) appendFileSync(process.env.PF_BOOT_TEST_TRACE, `${what.join(' ')}\n`);
}
/** A durable-write step: power-loss tests kill the process here (§I1.21). */
function step(label) {
  steps++;
  trace('step', steps, label);
  if (String(steps) === process.env.PF_BOOT_TEST_CRASH_AT) process.kill(process.pid, 'SIGKILL');
  if (label.trim() === process.env.PF_BOOT_TEST_FAIL_AT) { delete process.env.PF_BOOT_TEST_FAIL_AT; throw new Error('injected'); }
}
function fsyncPath(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  trace('fsync', path);
}
/** W(file, value): temp file, fsync, rename, fsync <c> (§I1.3). */
function W(name, value) {
  const temp = at(`.${name}-${randomUUID()}`);
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try { writeSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); trace('fsync', temp); } finally { closeSync(fd); }
    step(`before ${name} ${value.phase ?? ''}`);
    renameSync(temp, at(`${name}.json`));
    trace('rename', at(`${name}.json`));
    fsyncPath(C);
  } catch (error) {
    if (error instanceof Failure) throw error;
    log('state-write-failed', { file: `${name}.json` });
    fail('state-write-failed');
  }
  step(`after ${name} ${value.phase ?? ''}`);
}
function D(name) {
  step(`before delete ${name}`);
  unlinkSync(at(`${name}.json`));
  fsyncPath(C);
  step(`after delete ${name}`);
}
function readState(name, max) {
  let bytes;
  try { bytes = readFileSync(at(`${name}.json`)); } catch (error) { if (error.code === 'ENOENT') return; fail(`${name}-invalid`); }
  try { if (bytes.length > max) throw 0; return JSON.parse(utf8.decode(bytes)); } catch { fail(`${name}-invalid`); }
}

// ---- image (§I1.1, §I6.2) ----
function keyIdFor(key, name) {
  return `${name}-${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)}`;
}
function loadImage() {
  try {
    const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
    const base = JSON.parse(readFileSync(join(bootstrap, 'base.json'), 'utf8'));
    const channel = JSON.parse(readFileSync(join(bootstrap, 'channel.json'), 'utf8'));
    const origin = o => { try { const u = new URL(o); return u.origin === o && /^https?:$/.test(u.protocol); } catch { return false; } };
    const name = /^([a-z][a-z0-9]{0,15})-[0-9a-f]{16}$/.exec(channel.keyId)?.[1];
    const key = createPublicKey(channel.publicKeyPem);
    if (!arch || !isObj(base) || !Number.isSafeInteger(base.level) || base.level < 1 || base.platform !== `linux/${arch}` ||
        !versionParts(base.version) || !keysAre(channel, 'channel', 'origins', 'root', 'keyId', 'publicKeyPem') ||
        !wordPattern.test(channel.channel) || !Array.isArray(channel.origins) || channel.origins.length < 1 ||
        channel.origins.length > 8 || new Set(channel.origins).size !== channel.origins.length || !channel.origins.every(origin) ||
        !/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(channel.root) || !name || key.asymmetricKeyType !== 'ed25519' ||
        keyIdFor(key, name) !== channel.keyId) throw 0;
    return { channel: channel.channel, keyId: channel.keyId, key, level: base.level, platform: base.platform, version: base.version };
  } catch { fail('image-invalid', 4); }
}

// ---- release verification (§I1.7, §I2) ----
function checkName(name) {
  let text;
  try { text = utf8.decode(name); } catch { fail('release-layout-invalid'); }
  if (text === '.' || text === '..' || name.some(b => b < 0x20 || b === 0x7f)) fail('release-layout-invalid');
}
/** pf-tree-v1 manifest of DIR/ROOT (§I2.3). */
export function treeManifest(dir, root) {
  const files = [];
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs, { encoding: 'buffer' })) {
      checkName(name);
      const path = Buffer.concat([rel, Buffer.from('/'), name]);
      const child = join(abs, name.toString());
      const info = lstatSync(child);
      if (info.isDirectory()) walk(child, path);
      else if (info.isFile()) files.push({ path, child, mode: info.mode });
      else fail('release-layout-invalid');
    }
  };
  let top;
  try { top = lstatSync(join(dir, root)); } catch { fail('release-layout-invalid'); }
  if (!top.isDirectory()) fail('release-layout-invalid');
  walk(join(dir, root), Buffer.from(root));
  files.sort((a, b) => Buffer.compare(a.path, b.path));
  return Buffer.concat(files.map(({ path, child, mode }) => {
    const content = readFileSync(child);
    const digest = createHash('sha256').update(content).digest('hex');
    return Buffer.concat([Buffer.from(`${digest} ${mode & 0o111 ? 'x' : '-'} ${content.length} `), path, Buffer.from('\n')]);
  }));
}
export const treeDigest = (dir, root) => createHash('sha256').update(treeManifest(dir, root)).digest('hex');
/** Layout checks of §I2.1 and the four trees; .release.json is optional here (legacy and seed-equal checks). */
export function releaseTrees(dir) {
  const names = readdirSync(dir);
  if (names.some(n => ![...Object.values(ROOTS), '.release.json'].includes(n))) fail('release-layout-invalid');
  if (names.includes('.release.json') && !lstatSync(join(dir, '.release.json')).isFile()) fail('release-layout-invalid');
  const trees = Object.fromEntries(Object.entries(ROOTS).map(([c, r]) => [c, treeDigest(dir, r)]));
  const bin = readdirSync(join(dir, 'bin'));
  if (bin.length !== 1 || bin[0] !== 'pf' || !lstatSync(join(dir, 'bin/pf')).isFile()) fail('release-layout-invalid');
  return trees;
}
function strictBase64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4) fail('release-signature-invalid');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) fail('release-signature-invalid');
  return bytes;
}
/**
 * V(R) on DIR: {legacy:true} or {payload, trees}. FULL adds the layout and tree digests (step 6). LEGACY lists the
 * trusted unsigned ids (only ID is looked up there).
 */
export function verifyRelease(img, dir, version, { full = true, legacy = [], id } = {}) {
  let info;
  try { info = lstatSync(dir); } catch { fail('release-missing'); }
  if (!info.isDirectory()) fail('release-missing');
  const file = join(dir, '.release.json');
  try { info = lstatSync(file); } catch (error) {
    if (error.code !== 'ENOENT') fail('release-manifest-invalid');
    let pf;
    try { pf = lstatSync(join(dir, 'bin/pf')); } catch { /* checked below */ }
    if (id && legacy.includes(id) && pf?.isFile() && pf.size > 0) return { legacy: true };
    fail('release-unsigned');
  }
  if (!info.isFile() || info.size > 80 << 10) fail('release-manifest-invalid');
  let doc;
  try { doc = JSON.parse(utf8.decode(readFileSync(file))); } catch { fail('release-manifest-invalid'); }
  if (!keysAre(doc, 'schema', 'envelope') || doc.schema !== 1) fail('release-manifest-invalid');
  // Step 4: channel/envelope.mjs verifyEnvelope semantics on the re-serialised envelope object.
  const envelope = doc.envelope;
  if (Buffer.byteLength(JSON.stringify(envelope) ?? '') > 64 << 10 || !keysAre(envelope, 'key', 'payload', 'signature') ||
      envelope.key !== img.keyId) fail('release-signature-invalid');
  const bytes = strictBase64(envelope.payload);
  const signature = strictBase64(envelope.signature);
  if (signature.length !== 64 || !verify(null, bytes, img.key, signature)) fail('release-signature-invalid');
  // Step 5 (after envelope.mjs checkPayload).
  let p;
  try { p = JSON.parse(utf8.decode(bytes)); } catch { fail('release-manifest-invalid'); }
  const names = Array.isArray(p?.components) ? p.components.map(c => c?.name).sort().join() : '';
  if (!isObj(p) || !Number.isSafeInteger(p.schema) || p.schema < 2 || p.kind !== 'bundle' || p.channel !== img.channel ||
      typeof p.version !== 'string' || !strictVersion.test(p.version) || typeof p.published !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(p.published) || Number.isNaN(Date.parse(p.published)) ||
      new Date(p.published).toISOString().slice(0, 19) + 'Z' !== p.published || p.platform !== img.platform ||
      p.version !== version || !Number.isSafeInteger(p.requires?.base) || p.requires.base < 1 ||
      p.components.length !== 4 || names !== 'pf,station,web,workflows' ||
      !p.components.every(c => /^[0-9a-f]{64}$/.test(c.tree))) fail('release-manifest-invalid');
  if (p.requires.base > img.level) fail('base-too-old');
  const signed = Object.fromEntries(p.components.map(c => [c.name, c.tree]));
  if (full) {
    if (readdirSync(dir).length !== 5) fail('release-layout-invalid');
    const trees = releaseTrees(dir);
    if (Object.keys(ROOTS).some(c => trees[c] !== signed[c])) fail('release-tree-mismatch');
  }
  for (const name of LAUNCHER) {
    try { if (!lstatSync(join(dir, 'station/launcher', name)).isFile()) throw 0; } catch { fail('release-layout-invalid'); }
  }
  return { payload: p, trees: signed };
}

// ---- boot-state, selection, transition (§I1.4–§I1.6) ----
let img, bs, sel, seed;
const dirOf = r => join(RELEASES, r.id);
function freshState() {
  return { schema: 1, abi: 1, state: 'starting', running: null, legacy: [], seedCandidate: null, seedRejected: [],
    crash: null, lastOutcome: null };
}
function readBootState() {
  const value = readState('boot-state', 64 << 10);
  if (value === undefined) return;
  const strings = (a, test) => Array.isArray(a) && a.every(x => typeof x === 'string' && test(x));
  const crash = value.crash;
  if (!isObj(value) || value.schema !== 1 || !strings(value.legacy, x => uuidPattern.test(x)) ||
      !strings(value.seedRejected, x => !!versionParts(x)) || !(value.seedCandidate === null || isRef(value.seedCandidate)) ||
      !(crash === null || isObj(crash) && uuidPattern.test(crash.id) && strings(crash.failures, x => !Number.isNaN(Date.parse(x))) &&
        typeof crash.fallbackTried === 'boolean') || !(value.lastOutcome === null || isObj(value.lastOutcome))) fail('boot-state-invalid');
  return value;
}
function saveState(patch) {
  Object.assign(bs, patch, { schema: 1, abi: 1, image: { version: img.version, level: img.level, seed: img.version } });
  W('boot-state', bs);
}
function saveSelection(value) { W('selection', value); sel = value; }
function validTransition(t) {
  return isObj(t) && t.schema === 1 && uuidPattern.test(t.id) && ['upgrade', 'seed', 'revert', 'fallback'].includes(t.kind) &&
    isRef(t.from) && isRef(t.to) && t.from.id !== t.to.id &&
    ['requested', 'trial', 'committed', 'rolled-back', 'rejected'].includes(t.phase) &&
    (t.reason === null || codePattern.test(t.reason)) && isObj(t.payload);
}
function consistent(t, s) {
  const { current, pending } = s;
  switch (t.phase) {
    case 'requested': return same(current, t.from) && (pending === null || same(pending, t.to));
    case 'trial': return same(current, t.from) && same(pending, t.to) || same(current, t.to) && pending === null;
    case 'committed': return same(current, t.to) && pending === null;
    default: return same(current, t.from) && pending === null;
  }
}
/** The transition if valid and consistent with SEL; otherwise moved aside as stale (WRITE) or ignored. */
function readTransition(s = sel, write = true) {
  let t;
  try { t = readState('transition', 64 << 10); } catch { t = null; }
  if (t === undefined) return null;
  if (s && validTransition(t) && consistent(t, s)) return t;
  if (write) {
    renameSync(at('transition.json'), at('transition.stale.json'));
    fsyncPath(C);
    log('transition-stale', { id: t?.id });
  }
  return null;
}
const writeTransition = (t, patch) => { const next = { ...t, ...patch, updatedAt: iso() }; W('transition', next); return next; };
function outcome(t, kind, reason = null) {
  return { lastOutcome: { transition: t.id, kind: t.kind, outcome: kind, from: ref(t.from), to: ref(t.to), reason, notes: [], at: iso() } };
}
function rejectSeed(version, patch) {
  patch.seedRejected = [...bs.seedRejected.filter(v => v !== version), version].slice(-32);
  log('seed-rejected', { id: bs.seedCandidate?.id, version });
}
function removeRelease(id) {
  const t = readTransition(sel, false);
  const used = [sel?.current, sel?.previous, sel?.pending, t?.from, t?.to, bs.seedCandidate].some(r => r?.id === id);
  if (used) return;
  rmSync(join(RELEASES, id), { recursive: true, force: true });
  log('prune', { id });
  if (bs.legacy.includes(id)) saveState({ legacy: bs.legacy.filter(x => x !== id) });
}

// ---- process control (§I1.8–§I1.11) ----
function childEnv(r, dir, mode, { foster = false, transition = '', extra = {} } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PF_BOOT_')));
  return Object.assign(env, { PF_BOOT_ABI: '1', PF_STATION_LAUNCHER: 'm1', PF_BOOT_MODE: mode, PF_BOOT_RELEASE: r?.id ?? '',
    PF_BOOT_RELEASE_DIR: dir, PF_BOOT_VERSION: r?.version ?? img.version, PF_BOOT_FOSTER: foster ? '1' : '0',
    PF_BOOT_TRANSITION: transition, PF_BOOT_BASE_LEVEL: String(img.level), PF_BOOT_IMAGE_VERSION: img.version,
    PF_BOOT_STATE_DIR: C }, extra);
}
const launcherOf = (r, legacy) => legacy ? join(seedDir, 'station/launcher') : join(dirOf(r), 'station/launcher');
const groupGone = pgid => { try { process.kill(-pgid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
const signal = (pgid, name) => { try { process.kill(-pgid, name); } catch { /* already gone */ } };
/** Stop procedure P (§I1.10): SIGTERM the group, wait up to 85 s, SIGKILL, wait up to 5 s. */
async function stopGroup(pid, id) {
  if (!pid) return;
  const start = mono();
  signal(pid, 'SIGTERM');
  while (!groupGone(pid) && mono() - start < T.grace) await pause(10);
  const killed = !groupGone(pid);
  if (killed) {
    signal(pid, 'SIGKILL');
    const end = mono();
    while (!groupGone(pid) && mono() - end < T.kill) await pause(10);
  }
  log('stop', { id, ms: Math.round(mono() - start), killed: killed ? 1 : 0 });
}
let stopping = false;
let running = null;

function spawnGroup(argv, options) {
  const proc = spawn(process.execPath, argv, { ...options, detached: true });
  const c = { proc, pid: proc.pid, start: mono(), exited: false, code: null, signal: null };
  c.done = new Promise(resolve => {
    proc.once('exit', (code, sig) => { Object.assign(c, { exited: true, code, signal: sig }); nudge(); resolve(); });
    proc.once('error', () => { Object.assign(c, { exited: true, spawnError: true }); nudge(); resolve(); });
  });
  return c;
}

/** fd-3 line handling (§I1.9). */
function onLine(c, line) {
  const text = line.toString('latin1');
  if (line.length > 256 || !linePattern.test(text)) return invalidLine(c);
  c.lastLine = mono();
  const [verb, arg] = [text.split(' ')[0], text.slice(text.indexOf(' ') + 1)];
  if (verb === 'READY' && !c.ready) {
    Object.assign(c, { ready: true, readyAt: mono() });
    saveState({ state: c.trial ? 'trial' : 'running', running: { ...bs.running, ready: true, readyAt: iso() } });
    log('ready', { id: c.r.id, ms: Math.round(c.readyAt - c.start) });
  } else if (verb === 'FAIL' && !c.fail) c.fail = text.includes(' ') && codePattern.test(arg) ? arg : 'stage1-protocol';
  else if (verb === 'REASON' && text.includes(' ') && codePattern.test(arg)) {
    const last = bs.lastOutcome;
    if (c.transition && last?.transition === c.transition) {
      saveState({ lastOutcome: { ...last, notes: [...new Set([...(last.notes ?? []), arg])].slice(0, 8) } });
    } else log('reason', { id: c.r.id, code: arg });
  }
  nudge();
}
function invalidLine(c) { if (lineLogs++ < 10) log('line-invalid', { id: c.r.id }); }

/**
 * Starts stage 1 for R in MODE and supervises it until the leader exits and P emptied its group. TRIAL (a transition)
 * makes it a candidate: commit after READY + 15 s. Returns the process record with reason/fail/committed/stopped.
 */
async function runStage1(r, mode, t, { trial = null, legacy = false, extra = {} } = {}) {
  const dir = dirOf(r);
  const transition = t && (same(t.from, r) || same(t.to, r)) ? t.id : '';
  const c = spawnGroup([...NODE_ARGS, join(launcherOf(r, legacy), 'supervise.mjs')], { cwd: dir,
    env: childEnv(r, dir, mode, { foster: legacy, transition, extra: { PF_BOOT_FD: '3', ...extra } }),
    stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
  Object.assign(c, { r, trial, transition, lastLine: c.start, ready: false, committed: !trial });
  running = c;
  lineLogs = 0;
  if (!c.pid) await c.done;
  else {
    log('start', { id: r.id, version: r.version, mode, foster: legacy ? 1 : 0, pid: c.pid });
    let buffer = Buffer.alloc(0), discard = false;
    c.socket = c.proc.stdio[3];
    c.socket.on('error', () => {}).on('data', chunk => {
      if (c.exited) return;
      buffer = Buffer.concat([buffer, chunk]);
      for (let i; (i = buffer.indexOf(10)) !== -1;) {
        const line = buffer.subarray(0, i);
        buffer = buffer.subarray(i + 1);
        if (discard) discard = false; else onLine(c, line);
      }
      if (buffer.length > 256) { if (!discard) invalidLine(c); discard = true; buffer = Buffer.alloc(0); }
    });
    saveState({ state: trial ? 'trial' : 'starting', running: { id: r.id, version: r.version, mode, foster: legacy, pid: c.pid,
      since: iso(), ready: false, readyAt: null, transition: transition || null } });
    let steady = false;
    for (;;) {
      if (c.exited || c.fail) break;
      if (stopping) { c.stopped = true; break; }
      const now = mono();
      if (now - c.lastLine >= T.watchdog) { c.reason = 'watchdog'; break; }
      if (!c.ready && now - c.start >= T.readyCap) { c.reason = 'ready-timeout'; break; }
      if (!c.committed && c.ready && now - c.readyAt >= T.stable) { commit(c); continue; }
      if (c.ready && !steady && now - c.readyAt >= T.steady) { steady = true; onSteady(); }
      const due = [c.lastLine + T.watchdog, c.ready ? Infinity : c.start + T.readyCap,
        !c.committed && c.ready ? c.readyAt + T.stable : Infinity, c.ready && !steady ? c.readyAt + T.steady : Infinity];
      await waitAny(Math.max(0, Math.min(...due) - now));
    }
    await stopGroup(c.pid, r.id);
    await c.done;
    log('exit', { id: r.id, code: c.code, signal: c.signal, uptime: Math.round(mono() - c.start) });
  }
  running = null;
  return c;
}

// ---- switch, commit, rollback (§I1.13, §I1.14) ----
const trialMode = { upgrade: 'trial', seed: 'trial', revert: 'revert', fallback: 'fallback' };
function commitWrites(t, selectionDone) {
  const before = sel.previous;
  const back = t.kind === 'revert' || t.kind === 'fallback';
  if (!selectionDone) saveSelection({ current: ref(t.to), previous: back ? null : ref(t.from), pending: null });
  const next = writeTransition(t, { phase: 'committed' });
  const patch = { ...outcome(t, { upgrade: 'upgraded', seed: 'upgraded', revert: 'reverted', fallback: 'fallback' }[t.kind]), crash: null };
  if (t.kind === 'seed') patch.seedCandidate = null;
  if (back && newer(img.version, t.to.version) && seed) rejectSeed(img.version, patch);
  saveState(patch);
  log('trial-commit', { transition: t.id });
  if (before && !selectionDone) removeRelease(before.id);
  return next;
}
function commit(c) {
  c.committed = true;
  try { c.trial = commitWrites(c.trial, false); } catch (error) {
    // X7: keep the candidate running uncommitted; the next boot completes or rolls back per B7.
    if (error.code === 'state-write-failed') { c.commitFailed = true; return; }
    throw error;
  }
  c.socket?.write(`COMMITTED ${c.trial.id}\n`);
  saveState({ state: 'running', running: { ...bs.running } });
}
/** X8 / rejection on disk: pointer back to FROM, transition PHASE with REASON, outcome; seed handling. */
function backOut(t, phase, reason) {
  if (same(sel.current, t.to)) return commitWrites(t, true);
  if (sel.pending !== null) saveSelection({ ...sel, pending: null });
  writeTransition(t, { phase, reason });
  const patch = outcome(t, phase, reason);
  if (t.kind === 'seed') { rejectSeed(img.version, patch); patch.seedCandidate = null; }
  saveState(patch);
  log(phase === 'rejected' ? 'transition-rejected' : 'trial-rollback', { transition: t.id, reason });
}
/** X1–X4 for a requested transition T: the trial plan, or null after a rejection. */
function prepareSwitch(t) {
  saveState({ state: 'trial', running: null });
  log('switch', { transition: t.id, kind: t.kind, to: t.to.id });
  let reason = null;
  if (t.kind === 'fallback') reason = 'transition-invalid';
  else if (t.kind !== 'revert' && !newer(t.to.version, t.from.version)) reason = 'version-not-newer';
  else if (t.kind === 'seed' && !same(t.to, bs.seedCandidate)) reason = 'seed-mismatch';
  else if (t.kind === 'revert' && !same(t.to, sel.previous)) reason = 'revert-target-invalid';
  let legacy = false;
  if (!reason) {
    try { legacy = !!verifyRelease(img, dirOf(t.to), t.to.version, { legacy: bs.legacy, id: t.to.id }).legacy; }
    catch (error) { if (!(error instanceof Failure)) throw error; reason = error.code; log('release-rejected', { id: t.to.id, code: reason }); }
  }
  if (reason) { backOut(t, 'rejected', reason); return null; }
  let next;
  try {
    saveSelection({ ...sel, pending: ref(t.to) });
    next = writeTransition(t, { phase: 'trial', trialStartedAt: iso() });
  } catch (error) {
    if (error.code !== 'state-write-failed') throw error;
    backOut(t, 'rejected', 'state-write-failed');
    return null;
  }
  return { r: t.to, mode: trialMode[t.kind], t: next, trial: next, legacy };
}
/** B7 / after every exit: what to run next, performing the recovery writes on the way. */
function decide() {
  for (;;) {
    const t = readTransition();
    if (!t) return { r: sel.current, mode: 'normal', t: null };
    if (t.phase === 'requested') { const plan = prepareSwitch(t); if (plan) return plan; continue; }
    if (t.phase === 'trial' && same(sel.current, t.to)) return { r: t.to, mode: 'normal', t: commitWrites(t, true) };
    if (t.phase === 'trial') { backOut(t, 'rolled-back', 'trial-interrupted'); continue; }
    if (t.phase === 'committed') return { r: t.to, mode: 'normal', t };
    return { r: t.from, mode: 'rollback', t };
  }
}

// ---- crash loop, fallback, hold (§I1.14, §I1.15) ----
let consecutive = 0;
let holding = null;
function onSteady() {
  consecutive = 0;
  holding = null;
  if (bs.crash) saveState({ crash: null });
}
function crashEntry(r) {
  return bs.crash?.id === r.id ? bs.crash : { id: r.id, failures: [], fallbackTried: false };
}
/** Fallback plan if §I1.14 allows it (writes 1–3), else null. */
function tryFallback(reason) {
  const crash = crashEntry(sel.current);
  if (readTransition() || crash.fallbackTried || !sel.previous) return null;
  let legacy;
  try { legacy = !!verifyRelease(img, dirOf(sel.previous), sel.previous.version, { legacy: bs.legacy, id: sel.previous.id }).legacy; }
  catch (error) { if (!(error instanceof Failure)) throw error; log('release-rejected', { id: sel.previous.id, code: error.code }); return null; }
  saveState({ crash: { ...crash, fallbackTried: true } });
  saveSelection({ ...sel, pending: ref(sel.previous) });
  const now = iso();
  const t = { schema: 1, id: randomUUID(), kind: 'fallback', from: ref(sel.current), to: ref(sel.previous), phase: 'trial',
    reason, createdAt: now, updatedAt: now, trialStartedAt: now, payload: {} };
  W('transition', t);
  log('fallback', { transition: t.id, from: t.from.id, to: t.to.id });
  return { r: t.to, mode: 'fallback', t, trial: t, legacy };
}
async function sleepFor(ms) {
  const end = mono() + ms;
  while (!stopping && mono() < end) await waitAny(end - mono());
}
/** A crash of R (not in trial). Returns a plan (fallback) or null after waiting. */
async function crashed(r, c, reason) {
  consecutive++;
  const startup = !c || !c.ready || mono() - c.readyAt < T.startup;
  let crash = bs.crash;
  if (startup) {
    crash = crashEntry(r);
    crash = { ...crash, failures: [...crash.failures, iso()].slice(-5) };
    saveState({ crash });
  }
  const span = crash?.failures.length === 5 ? Date.parse(crash.failures[4]) - Date.parse(crash.failures[0]) : Infinity;
  const loop = startup && crash.id === sel.current.id && span <= T.loop || reason === 'verify';
  const delay = holding || loop ? T.hold : Math.min(2 ** (consecutive - 1) * 1000 * scale, T.backoffMax);
  log('crash', { id: r.id, n: consecutive, delay: Math.round(delay) });
  if (loop && !holding) {
    const plan = tryFallback(reason === 'verify' ? 'release-rejected' : 'crash-loop');
    if (plan) return plan;
    holding = reason === 'verify' ? 'release-rejected' : 'crash-loop';
    saveState({ state: 'hold', running: null });
    log('hold', { reason: holding });
  } else saveState({ state: holding ? 'hold' : 'backoff', running: null });
  await sleepFor(holding ? T.hold : delay);
  return null;
}
async function supervise(plan) {
  for (;;) {
    if (stopping) return;
    plan ??= decide();
    const { r, mode, t, trial } = plan;
    let legacy = !!plan.legacy;
    plan = null;
    if (!trial) {
      const start = mono();
      try { legacy = !!verifyRelease(img, dirOf(r), r.version, { legacy: bs.legacy, id: r.id }).legacy; }
      catch (error) {
        if (!(error instanceof Failure)) throw error;
        log('release-rejected', { id: r.id, code: error.code });
        plan = await crashed(r, null, 'verify');
        continue;
      }
      log('release-verified', { id: r.id, ms: Math.round(mono() - start) });
    }
    const offer = mode === 'normal' && !t && bs.seedCandidate && seedOffered ? {
      PF_BOOT_SEED_RELEASE: bs.seedCandidate.id, PF_BOOT_SEED_VERSION: bs.seedCandidate.version } : {};
    const c = await runStage1(r, mode, t, { trial, legacy, extra: offer });
    if (c.commitFailed) {   // X7 write failure: decide as B7 would on the next boot, from what is on disk
      sel = readState('selection', 4096);
      continue;
    }
    if (c.trial && !c.committed) {
      const reason = c.fail ?? (c.stopped ? 'trial-interrupted' : c.spawnError ? 'trial-spawn-failed'
        : c.reason === 'watchdog' ? 'trial-watchdog' : c.reason === 'ready-timeout' ? 'trial-timeout' : 'trial-exit');
      backOut(c.trial, 'rolled-back', reason);
      continue;
    }
    if (c.stopped) return;
    if (c.code === 75 && !c.fail && !c.reason) {
      const next = readTransition();
      if (next?.phase === 'requested' && same(next.from, r)) continue;
    }
    if (c.code === 76 && !c.fail && !c.reason) { await sleepFor(T.restart); continue; }
    plan = await crashed(r, c, c.fail ?? c.reason ?? 'exit');
  }
}

// ---- boot (§I1.12, §I1.16, §I1.17) ----
let seedOffered = false;
/** Locks the file through flock(1) on an inherited descriptor: returns the held fd, or null when someone holds it. */
function tryLock(path, flags = 'r') {
  let fd;
  try { fd = openSync(path, flags, 0o600); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const result = spawnSync('/usr/bin/flock', ['--nonblock', '--conflict-exit-code', '3', '0'], { stdio: [fd, 'ignore', 'ignore'] });
  if (result.status === 0) return fd;
  closeSync(fd);
  if (result.status !== 3) fail('stage0-internal');
  return null;
}
function syncTree(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const item = join(path, entry.name);
    if (entry.isDirectory()) syncTree(item); else fsyncPath(item);
  }
  fsyncPath(path);
}
function normalize(path) {
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const item = join(path, entry.name);
    if (entry.isDirectory()) normalize(item); else chmodSync(item, lstatSync(item).mode & 0o111 ? 0o700 : 0o600);
  }
}
/** §I2.4 for the seed: a new release directory, referenced by nothing yet. */
function installSeed() {
  const work = mkdtempSync(join(C, '.stage-'));
  try {
    const tree = join(work, 'tree');
    cpSync(seedDir, tree, { recursive: true, dereference: true });
    normalize(tree);
    verifyRelease(img, tree, img.version);
    syncTree(tree);
    const id = randomUUID();
    renameSync(tree, join(RELEASES, id));
    fsyncPath(RELEASES);
    step('after install');
    log('seed-install', { id, version: img.version });
    return { version: img.version, id };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
function checkSeed() {
  try { seed = verifyRelease(img, seedDir, img.version); return null; }
  catch (error) { if (!(error instanceof Failure)) throw error; seed = null; return error.code; }
}
const uuidDirs = () => readdirSync(RELEASES).filter(n => uuidPattern.test(n) && lstatSync(join(RELEASES, n)).isDirectory());
/** B6: unsigned releases byte-equal to the seed get the seed's .release.json. */
function adoptSeedEqual(t) {
  for (const r of [sel.current, sel.previous, sel.pending, t?.from, t?.to]) {
    if (!r || r.version !== img.version || !seed) continue;
    const dir = dirOf(r);
    try { lstatSync(join(dir, '.release.json')); continue; } catch { /* unsigned */ }
    let trees;
    try { trees = releaseTrees(dir); } catch { continue; }
    if (Object.keys(ROOTS).some(c => trees[c] !== seed.trees[c])) continue;
    const temp = at(`.release-${randomUUID()}`);
    const fd = openSync(temp, 'wx', 0o600);
    try { writeSync(fd, readFileSync(join(seedDir, '.release.json'))); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, join(dir, '.release.json'));
    fsyncPath(dir);
    log('release-adopted', { id: r.id, version: r.version });
    if (bs.legacy.includes(r.id)) saveState({ legacy: bs.legacy.filter(x => x !== r.id) });
  }
}
function prune(plan) {
  const t = readTransition(sel, false);
  const keep = new Set([sel.current, sel.previous, sel.pending, t?.from, t?.to, bs.seedCandidate, plan?.r].map(r => r?.id));
  for (const name of uuidDirs()) if (!keep.has(name)) { rmSync(join(RELEASES, name), { recursive: true, force: true }); log('prune', { id: name }); }
  for (const name of readdirSync(C)) {
    if (/^\.(stage|selection|transition|boot-state|release)-/.test(name)) rmSync(at(name), { recursive: true, force: true });
  }
  const present = new Set(uuidDirs());
  if (bs.legacy.some(id => !present.has(id))) saveState({ legacy: bs.legacy.filter(id => present.has(id)) });
}
/** B10 (§I1.16.2). */
function offerSeed() {
  const candidate = bs.seedCandidate;
  if (!readTransition() && seed && newer(img.version, sel.current.version) && !bs.seedRejected.includes(img.version)) {
    let reuse = false;
    if (candidate?.version === img.version) {
      try { verifyRelease(img, dirOf(candidate), candidate.version); reuse = true; } catch { /* reinstall */ }
    }
    if (!reuse) {
      saveState({ seedCandidate: installSeed() });
      if (candidate) removeRelease(candidate.id);
    }
    seedOffered = true;
    log('seed-offer', { id: bs.seedCandidate.id, version: img.version });
  } else if (candidate) {
    saveState({ seedCandidate: null });
    removeRelease(candidate.id);
  }
}
function adoptVolume() {
  let legacy = uuidDirs().filter(n => { try { lstatSync(join(RELEASES, n, '.release.json')); return false; } catch { return true; } });
  if (legacy.length > 64) legacy = legacy.filter(id => [sel.current, sel.previous, sel.pending].some(r => r?.id === id));
  bs.legacy = legacy;
  saveState({});
  log('legacy-adopted', { n: legacy.length });
}
async function finish(code = 0) {
  saveState({ state: 'stopped', running: null });
  process.exit(code);
}
async function boot() {
  logToFile = true;
  if (!probeLive()) { logToFile = false; log('lock-not-held'); fail('lock-not-held', 3); }
  mkdirSync(RELEASES, { recursive: true, mode: 0o700 });
  log('boot-start', { abi: 1, image: img.version, level: img.level });
  const onStop = name => { if (stopping) return; stopping = true; log('shutdown', { signal: name }); nudge(); };
  process.on('SIGTERM', onStop).on('SIGINT', onStop).on('SIGHUP', () => {});
  let first = false;
  try { bs = readBootState(); first = !bs; } catch { log('boot-state-invalid'); }
  bs ??= freshState();
  Object.assign(bs, { pid: process.pid, startedAt: iso() });
  for (;;) {
    try { sel = readState('selection', 4096); if (sel !== undefined && !validSelection(sel)) throw 0; break; }
    catch {
      log('selection-invalid');
      holding = 'selection-invalid';
      log('hold', { reason: holding });
      saveState({ state: 'hold', running: null });
      await sleepFor(T.hold);
      if (stopping) return finish();
    }
  }
  holding = null;
  const seedError = checkSeed();
  let plan = null;
  if (sel === undefined) {
    if (seedError) { log('seed-invalid', { code: seedError }); fail('seed-invalid', 4); }
    const r = installSeed();
    saveSelection({ current: r, previous: null, pending: null });
    saveState({});
  } else {
    if (first) adoptVolume();
    adoptSeedEqual(readTransition());
    plan = decide();
    if (!readTransition(sel, false) && sel.pending !== null) {
      log('pending-cleared', { id: sel.pending.id });
      saveSelection({ ...sel, pending: null });
    }
  }
  prune(plan);
  offerSeed();
  await supervise(plan);
  return finish();
}

// ---- offline revert, status, self-check, forwarding (§I1.18) ----
function forwardTarget() {
  const live = probeLive();
  let state = null, selection = null;
  try { state = readBootState() ?? null; } catch { /* ignored */ }
  try { selection = readState('selection', 4096); if (!validSelection(selection)) selection = null; } catch { selection = null; }
  const r = live && state?.running && isRef(ref(state.running)) ? ref(state.running) : selection?.current ?? null;
  const t = readTransition(selection, false);
  const transition = r && t && (same(t.from, r) || same(t.to, r)) ? t.id : '';
  if (r) {
    try {
      const v = verifyRelease(img, dirOf(r), r.version, { full: false, legacy: state?.legacy ?? [], id: r.id });
      return { r, dir: dirOf(r), launcher: launcherOf(r, v.legacy), foster: !!v.legacy, transition, pf: join(dirOf(r), 'bin/pf') };
    } catch (error) { if (!(error instanceof Failure)) throw error; }
  }
  try { verifyRelease(img, seedDir, img.version, { full: false }); } catch { fail('seed-invalid', 4); }
  return { r: r ?? { id: '', version: img.version }, dir: r ? dirOf(r) : seedDir, launcher: launcherOf(null, true),
    foster: true, transition, pf: join(seedDir, 'bin/pf') };
}
function forward(argv) {
  const t = forwardTarget();
  process.chdir(t.dir);
  process.execve(process.execPath, [process.execPath, ...NODE_ARGS, join(t.launcher, 'cli.mjs'), ...argv],
    childEnv(t.r, t.dir, 'cli', { foster: t.foster, transition: t.transition }));
}
function probeLive() {
  const fd = tryLock(at('supervisor.lock'));
  if (fd === null) { try { lstatSync(at('supervisor.lock')); return true; } catch { return false; } }
  closeSync(fd);
  return false;
}
function status() {
  const live = probeLive();
  let error = null, selection = null, state = null, t = null;
  try { selection = readState('selection', 4096) ?? null; if (selection && !validSelection(selection)) fail('selection-invalid'); }
  catch { error = 'selection-invalid'; selection = null; }
  try { state = readBootState() ?? null; } catch { error ??= 'boot-state-invalid'; }
  try { t = readState('transition', 64 << 10) ?? null; if (t && !validTransition(t)) throw 0; } catch { error ??= 'transition-invalid'; t = null; }
  const out = { abi: 1, image: { version: img.version, level: img.level, seed: img.version }, live,
    state: live ? state?.state ?? 'starting' : 'stopped', running: live ? state?.running ?? null : null, selection,
    transition: t && { id: t.id, kind: t.kind, phase: t.phase, from: t.from, to: t.to, reason: t.reason, trialStartedAt: t.trialStartedAt ?? null },
    lastOutcome: state?.lastOutcome ?? null, seedRejected: state?.seedRejected ?? [], legacy: state?.legacy ?? [],
    crash: state?.crash ?? null, error };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
function selfCheck() {
  const code = checkSeed();
  if (code) { log('seed-invalid', { code }); fail(code, 4); }
  process.stdout.write(`${JSON.stringify({ status: 'ok', abi: 1, image: { version: img.version, level: img.level },
    seed: { version: img.version, trees: seed.trees } })}\n`);
}
async function runSettle(r, legacy, t) {
  const c = spawnGroup([...NODE_ARGS, join(launcherOf(r, legacy), 'settle.mjs')], { cwd: dirOf(r),
    env: childEnv(r, dirOf(r), 'settle', { foster: legacy, transition: t.id }), stdio: ['ignore', 'inherit', 'inherit'] });
  while (!c.exited && mono() - c.start < T.settle) await waitAny(T.settle - (mono() - c.start));
  await stopGroup(c.pid, r.id);
  await c.done;
  log('settle-exit', { code: c.code, ms: Math.round(mono() - c.start) });
  return c.code === 0 && !c.spawnError;
}
async function revert(args) {
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = { '--expect-current': 'expect', '--to': 'to' }[args[i]];
    if (!name || name in opts || !uuidPattern.test(args[i + 1] ?? '')) fail('usage', 2);
    opts[name] = args[i + 1];
  }
  if (!opts.expect || !opts.to) fail('usage', 2);
  const answer = (status, reason, current, code) => {
    process.stdout.write(`${JSON.stringify({ status, mode: 'offline', reason, current: ref(current) ?? null })}\n`);
    if (reason) process.stderr.write(`${reason}\n`);
    return code;
  };
  try { lstatSync(C); } catch { return answer('refused', 'revert-expect-mismatch', null, 3); }
  if (tryLock(at('supervisor.lock'), 'a') === null) return forward(['revert', ...args]);
  logToFile = true;
  let first = false;
  try { bs = readBootState(); first = !bs; } catch { bs = null; }
  bs ??= freshState();
  try { sel = readState('selection', 4096); if (!validSelection(sel)) throw 0; } catch { sel = null; }
  if (!sel) return answer('refused', 'revert-expect-mismatch', null, 3);
  if (first) adoptVolume();
  saveState({ state: 'reverting', running: null, pid: process.pid });
  try {
    const t0 = readTransition();
    const prev = sel.previous;
    const refuse = reason => answer('refused', reason, sel.current, 3);
    if (t0) return refuse('revert-busy');
    if (sel.current.id !== opts.expect) return refuse('revert-expect-mismatch');
    if (!prev) return refuse('revert-no-previous');
    let legacy;
    if (prev.id !== opts.to) return refuse('revert-target-invalid');
    try { legacy = !!verifyRelease(img, dirOf(prev), prev.version, { legacy: bs.legacy, id: prev.id }).legacy; }
    catch (error) { if (!(error instanceof Failure)) throw error; return refuse('revert-target-invalid'); }
    const from = ref(sel.current);
    saveSelection({ ...sel, pending: ref(prev) });
    const now = iso();
    const t = { schema: 1, id: randomUUID(), kind: 'revert', from, to: ref(prev), phase: 'trial', reason: null,
      createdAt: now, updatedAt: now, trialStartedAt: now, payload: {} };
    W('transition', t);
    log('revert-offline', { from: from.id, to: prev.id });
    if (await runSettle(prev, legacy, t)) {
      saveSelection({ current: ref(prev), previous: null, pending: null });
      D('transition');
      const patch = outcome(t, 'reverted');
      if (newer(img.version, prev.version) && checkSeed() === null) rejectSeed(img.version, patch);
      saveState(patch);
      return answer('reverted', null, prev, 0);
    }
    saveSelection({ ...sel, pending: null });
    writeTransition(t, { phase: 'rolled-back', reason: 'settle-failed' });
    saveState(outcome(t, 'rolled-back', 'settle-failed'));
    return answer('failed', 'revert-settle-failed', from, 5);
  } finally { saveState({ state: 'stopped', running: null }); }
}
function runPf(args) {
  const t = forwardTarget();
  const env = { ...process.env };
  delete env.PF_STATION_PASSWORD;
  process.execve(t.pf, ['pf', ...args], env);
}

// Root with PF_STATION_USER=UID:GID (a root `docker exec` on Linux) first becomes that user (runtime.mjs:1801-1806).
function becomeStationUser(argv) {
  const target = /^(0|[1-9]\d{0,9}):(0|[1-9]\d{0,9})$/.exec(process.env.PF_STATION_USER ?? '');
  if (process.getuid?.() !== 0 || !target || target[1] === '0') return;
  process.execve('/usr/bin/setpriv', ['setpriv', '--reuid', target[1], '--regid', target[2], '--clear-groups', '--',
    process.execPath, ...process.execArgv, self, ...argv], process.env);
}

async function main(argv) {
  becomeStationUser(argv);
  process.umask(0o077);
  img = loadImage();
  const [command, ...args] = argv;
  if (['boot', 'status', 'self-check'].includes(command) && args.length || command === 'supervise' || command === undefined) {
    fail('usage', 2);
  }
  if (command === 'boot') return boot();
  if (command === 'run-pf') return runPf(args);
  if (command === 'status') return status();
  if (command === 'self-check') return selfCheck();
  if (command === 'revert') { process.exitCode = await revert(args) ?? 0; return; }
  return forward(argv);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch(error => {
    if (!(error instanceof Failure)) { log('stage0-internal'); trace('internal', JSON.stringify(String(error?.stack ?? error))); }
    if (running?.pid) signal(running.pid, 'SIGKILL');
    process.stderr.write(`${error instanceof Failure ? error.code : 'stage0-internal'}\n`);
    process.exit(error instanceof Failure ? error.exit : 70);
  });
}
