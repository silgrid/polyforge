import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { contains } from '@polyforge/kernel';
import { readSmallFile } from './state-file.ts';
import type { Pf } from '@polyforge/contract/host';

export type Config = {
  password: string;
  state: string;
  workspace: string;
  host: string;
  port: number;
  native?: {
    local: URL;
    localPreview: URL;
    tls?: { cert: string; key: string };
    installRoot: string;
    release: { version: string; minClient: string };
  };
  origin: URL;
  previewOrigin?: URL;
  web?: string;
  pf: string;
  pfCalls?: Pf;
  engineDown?: () => string | undefined;
  skill?: string;
  factoryWorkflows?: string;
  customWorkflows?: string;
};

function directory(path: string): string {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error('expected a directory');
  return canonical;
}

export type HostTlsProbe = (state: string) => { cert: string; key: string; found: 0 | 1 | 2 };

export function readConfig(env: NodeJS.ProcessEnv = process.env, releaseRoot?: string, hostTls?: HostTlsProbe): Config {
  const home = homedir();
  const legacyPassword = releaseRoot ? undefined : env.PF_STATION_PASSWORD;
  if (!releaseRoot && !validKey(legacyPassword)) throw new Error('PF_STATION_PASSWORD must be set and contain at most 4096 characters.');
  const statePath = env.PF_STATION_STATE ?? join(home, '.local', 'state', 'polyforge', 'station');
  const tls = releaseRoot && hostTls ? hostTls(statePath) : undefined;
  if (tls?.found === 1) throw new Error('host/tls must hold both server.crt and server.key.');
  const https = tls?.found === 2;
  const host = releaseRoot ? (https ? '0.0.0.0' : '127.0.0.1') : env.PF_STATION_HOST ?? '127.0.0.1';
  const rawPort = env.PF_STATION_PORT ?? '30141';
  const port = Number(rawPort);
  const limit = releaseRoot ? 65534 : 65535;
  if (!/^\d+$/.test(rawPort) || port < 1 || port > limit) throw new Error(`PF_STATION_PORT must be between 1 and ${limit}.`);
  const local = new URL(`${https ? 'https' : 'http'}://127.0.0.1:${port}`);
  const localPreview = new URL(`${https ? 'https' : 'http'}://127.0.0.1:${releaseRoot ? port + 1 : port}`);
  const rawOrigin = env.PF_STATION_ORIGIN || (releaseRoot ? local.origin : '');
  let origin: URL;
  try {
    origin = new URL(rawOrigin);
    if (!/^https?:\/\/[^/?#\\\s]+\/?$/.test(rawOrigin) || origin.username || origin.password) throw new Error();
  } catch {
    throw new Error('PF_STATION_ORIGIN must be an HTTP or HTTPS origin without path, query, fragment or credentials.');
  }
  const previewOrigin = env.PF_STATION_PREVIEW_ORIGIN ? readPreviewOrigin(env.PF_STATION_PREVIEW_ORIGIN, origin) :
    releaseRoot ? (origin.origin === local.origin ? localPreview : new URL(`${origin.protocol}//${origin.hostname}:8443`)) : undefined;
  const workPath = releaseRoot ? home : env.PF_STATION_WORKSPACE ?? '/workspace';
  let workspace: string;
  let web: string | undefined;
  let state: string;
  try { workspace = directory(workPath); } catch { throw new Error('PF_STATION_WORKSPACE must be an existing directory.'); }
  const webPath = releaseRoot ? join(releaseRoot, 'web') : env.PF_STATION_WEB;
  if (webPath !== undefined) {
    try { web = directory(webPath); } catch { throw new Error(`${releaseRoot ? 'The station Web root' : 'PF_STATION_WEB'} must be an existing directory.`); }
  }
  try {
    mkdirSync(statePath, { recursive: true, mode: 0o700 });
    state = directory(statePath);
  } catch { throw new Error('Cannot open PF_STATION_STATE.'); }
  if (web && (contains(web, state) || contains(state, web))) throw new Error('PF_STATION_WEB and PF_STATION_STATE must be disjoint.');
  const password = releaseRoot ? readHostKey(state) : legacyPassword!;
  if (releaseRoot) {
    const releaseDir = directory(releaseRoot);
    const parent = dirname(releaseDir);
    const installRoot = basename(parent) === 'releases' ? dirname(parent) : releaseDir;
    return { password, state, workspace, host, port, origin, previewOrigin, web, pf: join(releaseRoot, 'bin/pf'),
      native: { local, localPreview, ...(https && tls ? { tls: { cert: tls.cert, key: tls.key } } : {}),
        installRoot, release: readRelease(releaseRoot) } };
  }
  const pf = env.PF_STATION_PF ?? '/usr/local/bin/pf';
  if (!isAbsolute(pf) || pf.includes('\0')) throw new Error('PF_STATION_PF must be an absolute path.');
  return { password, state, workspace, host: host === '[::1]' ? '::1' : host, port, origin, previewOrigin, web, pf };
}

function readHostKey(state: string): string {
  let key: string | undefined;
  try { key = readFileSync(join(state, 'host', 'host-key'), 'utf8').split('\n')[0]; } catch {}
  if (!validKey(key)) throw new Error('host/host-key must contain a valid station key.');
  return key;
}

function validKey(value: string | undefined): value is string {
  return Boolean(value?.trim() && value.length <= 4096 && !value.includes('\0'));
}

function readRelease(root: string): { version: string; minClient: string } {
  const file = readSmallFile(join(root, '.release.json'), 16_384);
  const versionString = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  try {
    if (file.kind === 'file' && !file.changed) {
      const { version, minClient } = JSON.parse(file.bytes.toString('utf8'));
      if (typeof version === 'string' && versionString.test(version) && typeof minClient === 'string' && versionString.test(minClient)) {
        return { version, minClient };
      }
    }
  } catch {}
  throw new Error('Native .release.json must declare version and minClient.');
}

/** Another port of `origin`'s host name, never another name: the login cookie is host-only and must reach it. */
function readPreviewOrigin(raw: string, origin: URL): URL {
  const url = URL.parse(raw);
  if (!url || !/^https?:\/\/[^/?#\\\s]+\/?$/.test(raw) || url.username || url.password || !url.port ||
      url.protocol !== origin.protocol || url.hostname !== origin.hostname || url.host === origin.host) {
    throw new Error('PF_STATION_PREVIEW_ORIGIN must be PF_STATION_ORIGIN\'s scheme and host name on another, explicit port.');
  }
  return new URL(url.origin);
}

export function authorizedCwd(root: string, input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 4096 || input.includes('\0') || !isAbsolute(input)) return;
  try {
    const cwd = directory(input);
    if (contains(root, cwd)) return cwd;
  } catch {}
}
