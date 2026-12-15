import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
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
    /** The station's own TLS pair under <state>/host/tls: present when the native release answers https. */
    tls?: { cert: string; key: string };
    installRoot: string;
    release: { version: string; minClient: string };
  };
  /** PF_STATION_ORIGIN, the primary origin (origins.ts). */
  origin: URL;
  /**
   * PF_STATION_PREVIEW_ORIGIN: the primary's preview origin (origins.ts), its scheme and host name on another port, which
   * the installer or the Mac app publishes to the same ingress. Unset: the primary has none, and the page opens no 网页 tab.
   */
  previewOrigin?: URL;
  web?: string;
  /** The Bundle's pf (`<release>/bin/pf`, PF_STATION_PF): which installed Bundle this station is (settings-service.ts). */
  pf: string;
  /**
   * The station's pf: every pf call of the service, in this process against its engine (assemble.ts; src.ts sets it).
   * Without one (an embedding that runs no engine) every call answers that the engine is not running.
   */
  pfCalls?: Pf;
  /** While the engine does not run, the sentence the pages show (engine-state.ts engineDownText); src.ts sets it. */
  engineDown?: () => string | undefined;
  /** The Bundle's polyforge skill the station links into the harnesses' user-level skill directories (src.ts sets it). */
  skill?: string;
  /**
   * The engine's --workflows-dir as launched (src.ts sets it): in a Bundle the factory lanes, whose `_butler` the
   * butler's 恢复出厂 copies back over the host's installed one (butler.ts) and whose lanes the 工作流 page restores
   * (workflows.ts).
   */
  factoryWorkflows?: string;
  /** The workflow-author session's Pi extension (pi-extensions/workflow-author/index.ts; src.ts sets it, workflows.ts). */
  workflowAuthorExtension?: string;
};

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function directory(path: string): string {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error('expected a directory');
  return canonical;
}

/**
 * The native station's own TLS pair under <state>/host/tls: which of the two files exist and where they live. Settings
 * imports no host package, so the caller (the station's entry) probes the files itself and passes the answer here.
 */
export type HostTlsProbe = (state: string) => { cert: string; key: string; found: 0 | 1 | 2 };

export function readConfig(env: NodeJS.ProcessEnv = process.env, releaseRoot?: string, hostTls?: HostTlsProbe): Config {
  const home = homedir();
  const legacyPassword = releaseRoot ? undefined : env.PF_STATION_PASSWORD;
  if (!releaseRoot && !validKey(legacyPassword)) throw new Error('PF_STATION_PASSWORD must be set and contain at most 4096 characters.');
  const statePath = env.PF_STATION_STATE ?? join(home, '.local', 'state', 'polyforge', 'station');
  const tls = releaseRoot && hostTls ? hostTls(statePath) : undefined;
  // One file of the pair is a broken setup, not a mode to guess; the boot fails naming what to fix.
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
    // Plain HTTP is allowed on any host name: a remote workstation may be reached without TLS (the owner's call).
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
  try { key = readFileSync(join(state, 'host', 'host-key'), 'utf8').split('\n')[0]; } catch { /* reported below */ }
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
  } catch { /* report only the invalid field contract, never the file contents */ }
  throw new Error('Native .release.json must declare version and minClient.');
}

/**
 * The preview origin differs from `origin` by its port alone: the host login's cookie is host-only and ignores the port,
 * so it reaches the preview origin, and another host name would not get it.
 */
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
  } catch { /* missing or inaccessible */ }
}
