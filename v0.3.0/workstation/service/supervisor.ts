import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import type { RouteHandler } from './workspace-index.ts';

// The Bundle bootstrap and its supervisor (stage 1, workstation/launcher/) as the station's host routes reach them:
// /api/host/update runs the bootstrap, /api/host/aihub and /api/host/remote ask the supervisor over its control
// socket <state>/components/control.sock. All three share hostRoute's gates.
//
// From M (0.3.0-dev.26) the image's bootstrap is stage 0 of the two-stage launcher (workstation/boot/CONTRACT.md) and
// the supervisor is the release's own stage 1 (workstation/launcher/): stage 0 hands every subcommand it does not own
// (`check`, `upgrade`, `aihub …`) to stage 1's cli.mjs unchanged, so the paths below stay. What tells the two apart is
// PF_STATION_LAUNCHER (CONTRACT §I6.1): `m<ABI>` under the two-stage launcher, absent under the dev.22–25 launcher
// (an old image that took this Bundle from the old channel, plan-v2 §3.4). The station judges the launcher by that
// variable and stage 1's answers only, never by stage 0's files.

/** Where the image keeps the Bundle bootstrap. */
export const bundleBootstrap = '/opt/polyforge/bootstrap/bundle.mjs';
/** Where the image keeps its channel (CONTRACT §I6.2): the old three-key format on dev.22–25 images, the new one from M. */
export const imageChannelFile = '/opt/polyforge/bootstrap/channel.json';
/** A Bundle release version (semver, an optional pre-release). */
export const bundleVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const maxAnswerBytes = 64 * 1024;

/** Whether a station runs under the Bundle bootstrap: its file and its supervisor's control socket exist. */
export function bundleSupervised(bootstrap: string, state: string): boolean {
  try { return lstatSync(bootstrap).isFile() && lstatSync(join(state, 'components', 'control.sock')).isSocket(); }
  catch { return false; }
}

/**
 * The launcher a station runs under, from PF_STATION_LAUNCHER: `{abi}` under the two-stage launcher (`m1` is ABI 1; a
 * value that does not parse still counts as present, CONTRACT §I6.1, with `abi` undefined), or undefined when the
 * variable is absent — the dev.22–25 launcher, which knows neither `check`'s new fields nor, before dev.25, `aihub`.
 */
export function stationLauncher(env: NodeJS.ProcessEnv = process.env): { abi?: number } | undefined {
  const value = env.PF_STATION_LAUNCHER;
  if (value === undefined) return;
  const abi = /^m[1-9][0-9]{0,5}$/.test(value) ? Number(value.slice(1)) : undefined;
  return abi === undefined ? {} : { abi };
}

/** The image's channel.json as the station reads it: the old format's origin, or the new format's channel. */
export type ImageChannel = { format: 'legacy'; origin: string } | { format: 'current'; channel: string; origins: string[] };

/**
 * The image's channel.json (CONTRACT §I6.2): `legacy` when it has an `origin` key (the old three-key format), `current`
 * when it has `origins`; undefined when absent, unreadable or neither.
 */
export function readImageChannel(path: string = imageChannelFile): ImageChannel | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024) return;
    const doc = record(JSON.parse(readFileSync(fd, 'utf8')));
    if (!doc || ('origin' in doc) === ('origins' in doc)) return;
    const origin = (value: unknown) => {
      try { return typeof value === 'string' && new URL(value).origin === value ? value : undefined; } catch { return; }
    };
    if ('origin' in doc) {
      const found = origin(doc.origin);
      return found ? { format: 'legacy', origin: found } : undefined;
    }
    const origins = Array.isArray(doc.origins) ? doc.origins.map(origin) : [];
    if (typeof doc.channel !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(doc.channel) || !origins.length ||
        origins.some(item => !item)) return;
    return { format: 'current', channel: doc.channel, origins: origins as string[] };
  } catch { return; } finally { closeSync(fd); }
}

/**
 * Which kind of host this is, as far as its container tells: `linux` when the Linux installer passed where its
 * directories live (PF_STATION_STATE_HOST, PF_STATION_WORKSPACE_HOST), else `mac` (the Mac app passes neither).
 * `dataDir` is the installer's --data-dir (the state directory is its `station/`), null when unknown.
 */
export function hostKind({ stateHost, workspaceHost }: { stateHost?: string | null; workspaceHost?: string | null }):
  { platform: 'mac' | 'linux'; dataDir: string | null } {
  if (!stateHost && !workspaceHost) return { platform: 'mac', dataDir: null };
  const state = stateHost?.replace(/\/+$/, '');
  return { platform: 'linux', dataDir: state && basename(state) === 'station' && dirname(state) !== state ? dirname(state) : null };
}

/** The project's home page, where the Mac app and the Linux installer are published (plan-v2 §3.1). */
export const homePage = 'https://polyforge.silgrid.ai';
/** The Mac app's one-line install (the home page's command, V/site/build.mjs installCmd). */
export const macInstallCommand = `curl -fsSL ${homePage}/install-mac.sh | sh`;
/**
 * The Linux upgrade, run in the unpacked installer of the home page (install-workstation.sh --upgrade); without a known
 * data directory it names the placeholder for the owner to fill in.
 */
export function linuxUpgradeCommand(dataDir: string | null): string {
  const shown = dataDir === null ? '<安装时的数据目录>' : /^\/[A-Za-z0-9._/+-]*$/.test(dataDir) ? dataDir
    : `'${dataDir.replaceAll("'", `'\\''`)}'`;
  return `./install-workstation.sh --upgrade --data-dir ${shown} --key-stdin`;
}

/** One line of JSON to the supervisor's control socket and its one answer: `{value}` or `{error, …}`. */
export function askSupervisor(socket: string, input: Data, timeoutMs: number): Promise<Data> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error, value?: Data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error('supervisor-timeout')), timeoutMs);
    connection.once('connect', () => connection.write(`${JSON.stringify(input)}\n`));
    connection.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxAnswerBytes) return finish(new Error('supervisor-response-invalid'));
      chunks.push(chunk);
    });
    connection.once('error', () => finish(new Error('supervisor-unavailable')));
    connection.once('close', () => {
      try {
        const answer = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (answer) return finish(undefined, answer);
      } catch { /* not one JSON line */ }
      finish(new Error('supervisor-response-invalid'));
    });
  });
}

/**
 * One host route's gates: no query; GET answers `get()` between two login checks; POST — a write, which station.ts
 * admits — needs the workstation's own Origin and a JSON body of at most `bodyBytes`, and `post` answers its status and
 * body; any other method is 405. `name` words the query refusal (`The <name> does not accept query parameters.`).
 */
export function hostRoute(path: string, name: string, bodyBytes: number, { get, post }: {
  get: () => Data | Promise<Data>;
  post: (input: Data, verify: () => void) => Promise<[number, Data]>;
}): RouteHandler {
  return async (req, res, url, { verify, origin }) => {
    if (url.pathname !== path) return false;
    if (url.search) throw new HttpError(400, `The ${name} does not accept query parameters.`);
    if (req.method === 'GET') {
      verify();
      const answer = await get();
      verify();
      json(res, 200, answer);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (req.headers.origin !== origin.origin) throw new HttpError(403, 'Workstation Origin required.');
    const [status, answer] = await post(await readJson(req, bodyBytes), verify);
    json(res, status, answer);
    return true;
  };
}
