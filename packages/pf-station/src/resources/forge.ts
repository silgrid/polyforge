// forge.ts — the production driver.Forge (polyforge#245; polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/forge.go. It answers the station's own command environment for git and gh, and takes a
// step's single-dispatch merge lock through the landing-lease manager (landing.ts): the same server key and the same
// before-merge check as the lanes' declared interval (decided Q4).
//
// Reach: station code only — the drivers this station runs call it in-process through the driver config's forge; no
// route serves it. The command environment is the station's own (the machine's gh account), never a step's.

import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { AihubClient } from '@polyforge/pf-core/aihub';
import { CapsuleJSON, Identity } from '@polyforge/pf-core/capsule';
import { decode } from '@polyforge/pf-core/contract';
import type { driver } from '@polyforge/pf-engine/seams';
import { command } from '@polyforge/pf-engine/taskrepo';
import type { LeaseHub, Leases } from './landing.ts';

/** One work item's forge binding (Go cellForge{d, wi, capsuleDir}). */
export interface ForgeBinding {
  /** Go d.commandEnv(): the station's git/gh environment (E6) */
  commandEnv(): string[];
  /** Go d.leases (intervalLeasesOf of the Cell's manager) */
  leases: Leases;
  wi: string;
  capsuleDir: string;
}

/**
 * Go cellForge — port factory: commandEnv is the station's; lockRepo takes the repository's landing lease for one
 * dispatch, keyed by the CLAIM REPO NAME the merge-lock key (a normalized origin identity) resolves to, because
 * `pf step lock-check --repo <name>` is what every merge script calls before its real merge (decided Q6).
 */
export function cellForge(b: ForgeBinding): driver.Forge {
  return {
    commandEnv: () => b.commandEnv(),
    lockRepo: async (signal, repo) => b.leases.holdRepo(signal, b.wi, b.capsuleDir, await claimRepoName(b.capsuleDir, repo)),
  };
}

/**
 * Go claimRepoName: the claim repo whose clone carries the key's origin; a key no clone matches falls back to its
 * last path element without ".git".
 */
export async function claimRepoName(capsuleDir: string, key: string): Promise<string> {
  const want = originIdentity(key);
  for (const name of await claimRepoNames(capsuleDir)) {
    if (originIdentity(await repoOriginURL(capsuleDir, name)) === want) return name;
  }
  const i = Math.max(key.lastIndexOf('/'), key.lastIndexOf(':'));
  if (i >= 0 && i + 1 < key.length) {
    const last = key.slice(i + 1);
    return last.endsWith('.git') ? last.slice(0, -'.git'.length) : last;
  }
  return key;
}

/** Go claimRepoNames (forge.go): the capsule's task repo names (capsule.json); [] when unreadable. */
export async function claimRepoNames(capsuleDir: string): Promise<string[]> {
  try {
    const id = decode(Identity, (await readFile(join(capsuleDir, CapsuleJSON))).toString('utf8'));
    return Object.keys(id.repos ?? {});
  } catch {
    return [];
  }
}

/** Go repoOriginURL: the origin remote of a claim repo's clone ("" when unreadable). */
export async function repoOriginURL(capsuleDir: string, name: string): Promise<string> {
  const r = await command(AbortSignal.timeout(60_000), null, join(capsuleDir, 'repos', name), 'remote', 'get-url', 'origin').run();
  return r.err !== null ? '' : r.stdout.trim();
}

/**
 * The parts of url.Parse(u) originIdentity reads (Host, Hostname(), Path); null where url.Parse answers an error:
 * a control byte, an invalid scheme with a colon in the first segment, a bad userinfo/host/port, a bad %-escape.
 */
function parseGoURL(raw: string): { host: string; hostname: string; path: string } | null {
  for (const c of Buffer.from(raw, 'utf8')) if (c < 0x20 || c === 0x7f) return null;
  let rest = raw;
  const hash = rest.indexOf('#');
  if (hash >= 0) rest = rest.slice(0, hash);
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(rest);
  if (m === null) {
    // getScheme: a ':' before any invalid byte makes the whole text the path; a colon in its first segment refuses
    return null;
  }
  rest = rest.slice(m[0].length);
  const q = rest.indexOf('?');
  if (q >= 0) rest = rest.slice(0, q);
  let host = '';
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2);
    const authority = slash >= 0 ? rest.slice(2, slash) : rest.slice(2);
    rest = slash >= 0 ? rest.slice(slash) : '';
    const at = authority.lastIndexOf('@');
    host = at >= 0 ? authority.slice(at + 1) : authority;
    if (at >= 0 && !/^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(authority.slice(0, at))) return null;
    if (unescape(host) === null) return null;
  }
  let hostname = host;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return null;
    const port = host.slice(end + 1);
    if (port !== '' && !/^:\d*$/.test(port)) return null;
    hostname = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon >= 0) {
      if (!/^\d*$/.test(host.slice(colon + 1))) return null;
      hostname = host.slice(0, colon);
    }
  }
  const path = unescape(rest);
  if (path === null) return null;
  return { host, hostname, path };
}

/** url.PathUnescape's %-decoding (null on a malformed escape). */
function unescape(s: string): string | null {
  if (!/^(?:[^%]|%[0-9A-Fa-f]{2})*$/.test(s)) return null;
  try {
    return Buffer.from(s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  } catch {
    return null;
  }
}

/** filepath.Clean on a slash path ("" → "."). */
function cleanPath(p: string): string {
  if (p === '') return '.';
  const r = posix.normalize(p);
  return r.length > 1 && r.endsWith('/') ? r.slice(0, -1) : r;
}

/**
 * Go originIdentity: a URL or an SCP-style remote to `host/path` (no scheme, user, port, trailing `/` or `.git`,
 * lower-cased); a local path to the path cleaned.
 */
export function originIdentity(raw: string): string {
  const u = raw.trim();
  if (u === '') return '';
  let host = '';
  let path = u;
  const sep = u.indexOf('://');
  if (sep >= 0) {
    const scheme = u.slice(0, sep);
    const parsed = parseGoURL(u);
    if (parsed !== null && parsed.host !== '') {
      host = parsed.hostname;
      path = parsed.path;
    } else if (parsed !== null) {
      path = parsed.path;
    } else if (scheme.toLowerCase() === 'file') {
      path = u.slice(sep + 3);
    }
  } else {
    const i = u.indexOf(':');
    if (i > 0 && !u.slice(0, i).includes('/')) {
      host = u.slice(0, i);
      path = u.slice(i + 1);
      const at = host.lastIndexOf('@');
      if (at >= 0) host = host.slice(at + 1);
    }
  }
  path = path.replace(/\/+$/, '');
  if (path.endsWith('.git')) path = path.slice(0, -'.git'.length);
  if (host === '') return cleanPath(path);
  return (host + '/' + path.replace(/^\/+|\/+$/g, '')).toLowerCase();
}

/** Go leaseHubOf: the lease face of the Cell's hub when it is the production aihub client, else null. */
export function leaseHubOf(hub: unknown): LeaseHub | null {
  return hub instanceof AihubClient ? hub : null;
}
