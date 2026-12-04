// Shared pieces of stage 1 (boot/CONTRACT.md §I1.22): reason codes, versions, the state paths, durable writes and the
// release this process was started for (the PF_BOOT_* environment stage 0 sets, §I1.8). Imports only node: modules.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

export const internalHost = '127.0.0.1';
export const stationPort = 30142;
export const ingressPort = 30141;
export const maxArchive = 256 * 1024 * 1024;
export const maxExpanded = 512 * 1024 * 1024;
export const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const codePattern = /^[a-z][a-z0-9-]{0,63}$/;
// The image's stage 0 directory: channel.json, base.json, seed/. PF_LAUNCHER_TEST_BOOTSTRAP points tests at a
// temporary image; images never set it.
export const bootstrapDir = process.env.PF_LAUNCHER_TEST_BOOTSTRAP || '/opt/polyforge/bootstrap';

// A fixed reason code, never user data. `extra` carries the numbers of a refusal (aihub-busy's counts).
export class Failure extends Error {
  constructor(code, extra) {
    super(code);
    this.extra = extra;
  }
}

export const reasonOf = (error, fallback) => error instanceof Failure ? error.message : fallback;

// One diagnostic line on stderr (the container log): `launcher <code>`, fixed codes only.
export function diagnostic(code) {
  process.stderr.write(`launcher ${code}\n`);
}

export function versionParts(version) {
  if (typeof version !== 'string' || version.length > 128) return;
  const match = versionPattern.exec(version);
  if (!match || match[0] !== version) return;
  const prerelease = match[4]?.split('.');
  if (prerelease?.some(part => /^0\d+$/.test(part))) return;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

/** SemVer 2.0 precedence: whether `latest` is newer than `current` (both valid versions). */
export function newer(latest, current) {
  const a = versionParts(latest);
  const b = versionParts(current);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  if (!a.prerelease || !b.prerelease) return !a.prerelease && !!b.prerelease;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === right) continue;
    const x = /^\d+$/.test(left);
    const y = /^\d+$/.test(right);
    if (x && y) return BigInt(left) > BigInt(right);
    return x === y ? left > right : y;
  }
  return a.prerelease.length > b.prerelease.length;
}

/** A release reference {version, id} (CONTRACT §I1.3). */
export function release(value) {
  return !!value && typeof value === 'object' && !!versionParts(value.version) && typeof value.id === 'string' &&
    uuidPattern.test(value.id);
}
export const ref = value => value && { version: value.version, id: value.id };
export const sameRelease = (a, b) => !!a && !!b && a.id === b.id && a.version === b.version;

export function paths() {
  const state = process.env.PF_STATION_STATE ?? '/var/lib/polyforge/station';
  const root = process.env.PF_BOOT_STATE_DIR || join(state, 'components');
  return { state, root, releases: join(root, 'releases'), selection: join(root, 'selection.json'),
    transition: join(root, 'transition.json'), bootState: join(root, 'boot-state.json'),
    downloads: join(root, 'downloads'), control: join(root, 'control.sock'),
    data: process.env.POLYFORGE_DATA_DIR ?? join(state, 'polyforge-data'),
    config: join(process.env.XDG_CONFIG_HOME ?? join(state, 'polyforge-config'), 'polyforge', 'cli.toml'),
    aihub: join(state, 'aihub'), tailscale: join(state, 'tailscale') };
}

/**
 * The release stage 0 started this process for (§I1.8): {version, id, dir, mode, foster, transition, seed?, baseLevel,
 * imageVersion}. `id` is '' only when a CLI falls back to the image's seed without a selection.
 */
export function bootRelease(env = process.env) {
  const seed = env.PF_BOOT_SEED_RELEASE && { version: env.PF_BOOT_SEED_VERSION, id: env.PF_BOOT_SEED_RELEASE };
  const level = Number(env.PF_BOOT_BASE_LEVEL);
  return { version: env.PF_BOOT_VERSION, id: env.PF_BOOT_RELEASE ?? '', dir: env.PF_BOOT_RELEASE_DIR,
    mode: env.PF_BOOT_MODE, foster: env.PF_BOOT_FOSTER === '1', transition: env.PF_BOOT_TRANSITION || null,
    ...(seed && { seed }), baseLevel: Number.isSafeInteger(level) && level > 0 ? level : undefined,
    imageVersion: env.PF_BOOT_IMAGE_VERSION };
}

/** Whether stage 0 (ABI 1) started this process: PF_BOOT_ABI=1 and a valid release. */
export function underStage0(self, env = process.env) {
  return env.PF_BOOT_ABI === '1' && !!versionParts(self.version) && typeof self.dir === 'string' && self.dir !== '';
}

export async function syncPath(path) {
  const file = await open(path, 'r');
  try { await file.sync(); } finally { await file.close(); }
}

/** Temp file → fsync → rename → fsync the directory (CONTRACT §I1.3 W). `prefix` names the temp file. */
export async function writeAtomic(path, text, prefix = '.tmp-') {
  const temp = join(dirname(path), `${prefix}${randomUUID()}`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally { await file.close(); }
  await rename(temp, path);
  await syncPath(dirname(path));
}

export function writeJson(path, value, prefix) {
  return writeAtomic(path, `${JSON.stringify(value)}\n`, prefix);
}

export function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
}

export function utcStamp() {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

/** The environment of a product process: no stage 0 private variables (CONTRACT §I6.1), no fd 3. */
export function productEnv(base = process.env) {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith('PF_BOOT_')));
}

// mise's shims for the daemon (`pf supervise`), exactly as service/mise-shims.ts gives them to terminals and agents
// (plan-v2 §7.1, F10/F11; MST 12-02): $MISE_DATA_DIR/shims first on PATH (once) and the four MISE_*_DIR named, so the
// work-item step agents pf spawns find the toolchains Settings → 开发环境 installed. The image's MISE_*_DIR win; else
// HOME's XDG places. An image without mise (dev.22–25) has no shims directory: the entry finds nothing.
// MISE_TRUSTED_CONFIG_PATHS names the workspace root (PF_STATION_WORKSPACE, as the station reads it), so a workspace's
// own .mise.toml applies to the agents without a `mise trust` prompt.
const miseNames = { MISE_CONFIG_DIR: ['.config', 'mise'], MISE_DATA_DIR: ['.local', 'share', 'mise'],
  MISE_CACHE_DIR: ['.cache', 'mise'], MISE_STATE_DIR: ['.local', 'state', 'mise'] };

export function withMiseShims(env, home = env.HOME || homedir()) {
  const dirs = Object.fromEntries(Object.entries(miseNames).map(([key, parts]) =>
    [key, env[key] && isAbsolute(env[key]) ? env[key] : join(home, ...parts)]));
  const shims = join(dirs.MISE_DATA_DIR, 'shims');
  const path = env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  return { ...env, ...dirs, MISE_TRUSTED_CONFIG_PATHS: env.PF_STATION_WORKSPACE || '/workspace',
    PATH: [shims, ...path.split(delimiter).filter(entry => entry && entry !== shims)].join(delimiter) };
}
