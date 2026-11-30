import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

export type Config = {
  password: string;
  state: string;
  workspace: string;
  host: string;
  port: number;
  origin: URL;
  web?: string;
  /** The trusted pf binary every pf call runs (always with an explicit --profile where a Cell is meant). */
  pf: string;
  /** The Bundle's polyforge skill the station links into the harnesses' user-level skill directories (src.ts sets it). */
  skill?: string;
  /** The failed start precondition (station-preflight.ts) that src.ts found, if any: an outdated Mac app or image. */
  stationIssue?: string;
};

const loopback = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function directory(path: string): string {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error('expected a directory');
  return canonical;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const password = env.PF_STATION_PASSWORD;
  if (!password?.trim() || password.length > 4096 || password.includes('\0')) {
    throw new Error('PF_STATION_PASSWORD must be set and contain at most 4096 characters.');
  }
  const host = env.PF_STATION_HOST ?? '127.0.0.1';
  const rawOrigin = env.PF_STATION_ORIGIN ?? '';
  let origin: URL;
  try {
    origin = new URL(rawOrigin);
    if (!/^https?:\/\/[^/?#\\\s]+\/?$/.test(rawOrigin) || origin.username || origin.password ||
        !(origin.protocol === 'https:' || (origin.protocol === 'http:' && loopback.has(origin.hostname) && loopback.has(host)))) {
      throw new Error();
    }
  } catch {
    throw new Error('PF_STATION_ORIGIN must be an HTTPS origin or an HTTP origin on a loopback listener.');
  }
  const rawPort = env.PF_STATION_PORT ?? '30141';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) throw new Error('PF_STATION_PORT must be between 1 and 65535.');
  const statePath = env.PF_STATION_STATE ?? join(homedir(), '.local', 'state', 'polyforge', 'station');
  const workPath = env.PF_STATION_WORKSPACE ?? '/workspace';
  let workspace: string;
  let web: string | undefined;
  let state: string;
  try { workspace = directory(workPath); } catch { throw new Error('PF_STATION_WORKSPACE must be an existing directory.'); }
  if (env.PF_STATION_WEB !== undefined) {
    try { web = directory(env.PF_STATION_WEB); } catch { throw new Error('PF_STATION_WEB must be an existing directory.'); }
  }
  try {
    mkdirSync(statePath, { recursive: true, mode: 0o700 });
    state = directory(statePath);
  } catch { throw new Error('Cannot open PF_STATION_STATE.'); }
  if (web && (contains(web, state) || contains(state, web))) throw new Error('PF_STATION_WEB and PF_STATION_STATE must be disjoint.');
  const pf = env.PF_STATION_PF ?? '/usr/local/bin/pf';
  if (!isAbsolute(pf) || pf.includes('\0')) throw new Error('PF_STATION_PF must be an absolute path.');
  return { password, state, workspace, host: host === '[::1]' ? '::1' : host, port, origin, web, pf };
}

export function authorizedCwd(root: string, input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 4096 || input.includes('\0') || !isAbsolute(input)) return;
  try {
    const cwd = directory(input);
    if (contains(root, cwd)) return cwd;
  } catch { /* missing or inaccessible */ }
}
