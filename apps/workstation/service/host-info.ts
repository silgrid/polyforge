import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import { imageChannelFile, readImageChannel } from './supervisor.ts';
import type { RouteHandler } from './workspace-index.ts';

// 设置 › 主机 › 版本: whether this host is a 开发版 host and the update channel it picked, the owner's two choices, in
// <state>/components/host-info.json. Stage 1 reads the same file and computes the same defaults
// (launcher/channel.mjs readHostInfo, boot/CONTRACT.md 附录 H): its format and defaults must agree with this module's.
// The container's PF_STATION_DEV=1 decides `dev` once, when the file is written first; afterwards the file holds, and
// only this route changes it. Writing it installs nothing: stage 1 checks again at once.

export const hostInfoRoute = '/api/settings/host-info';
export const hostInfoFile = 'host-info.json';
export const updateChannels = ['release', 'rc', 'dev'] as const;
export type UpdateChannel = typeof updateChannels[number];
export type HostInfo = { dev: boolean; channel: UpdateChannel };
const isUpdateChannel = (value: unknown): value is UpdateChannel => updateChannels.includes(value as UpdateChannel);

/** The channels a host may pick: 开发版 only on a dev host. */
export const channelChoices = (dev: boolean): UpdateChannel[] => dev ? [...updateChannels] : ['release', 'rc'];

export type HostInfoView =
  | (HostInfo & { choices: UpdateChannel[] })
  /** A station the Bundle does not run, or an image on another channel than the three: nothing to choose. */
  | { dev: null; channel: null; choices: [] };

/** The file's record, or undefined when absent or not exactly {schema: 1, dev, channel} with a channel `dev` may pick. */
export function parseHostInfo(bytes: Buffer): HostInfo | undefined {
  try {
    const value = record(JSON.parse(bytes.toString('utf8')));
    if (!value || Object.keys(value).sort().join() !== 'channel,dev,schema' || value.schema !== 1 ||
        typeof value.dev !== 'boolean' || !isUpdateChannel(value.channel) || !channelChoices(value.dev).includes(value.channel)) return;
    return { dev: value.dev, channel: value.channel };
  } catch { return; }
}

export function createHostInfo({ state, channelFile = imageChannelFile, env = process.env, changed = () => {} }: {
  state: string; channelFile?: string;
  /** PF_STATION_DEV, the container's parameter. */
  env?: NodeJS.ProcessEnv;
  /** After a write: the next check should not wait for its period. */
  changed?: () => void;
}): { handle: RouteHandler; view: () => HostInfoView; ensure: () => void } {
  const components = join(state, 'components');
  const file = join(components, hostInfoFile);

  function image(): string | undefined {
    const found = readImageChannel(channelFile);
    return found?.format === 'current' ? found.channel : undefined;
  }

  /** A Bundle host on a public channel; an image of another one (a rehearsal's test channel) follows that one alone. */
  function bundleHost(): boolean {
    try { return isUpdateChannel(image()) && lstatSync(components).isDirectory(); } catch { return false; }
  }

  /** What an absent file means: the container's parameter, and the image's channel where this host may pick it. */
  function defaults(): HostInfo {
    const dev = env.PF_STATION_DEV === '1';
    return { dev, channel: dev ? 'dev' : image() === 'release' ? 'release' : 'rc' };
  }

  function read(): HostInfo {
    const found = readSmallFile(file, 256);
    return (found.kind === 'file' ? parseHostInfo(found.bytes) : undefined) ?? defaults();
  }

  const write = (info: HostInfo) => writeFileAtomic(file, `${JSON.stringify({ schema: 1, ...info })}\n`);

  function view(): HostInfoView {
    if (!bundleHost()) return { dev: null, channel: null, choices: [] };
    const info = read();
    return { ...info, choices: channelChoices(info.dev) };
  }

  /** At the station's start: an absent or unreadable file is written from the defaults, an existing one stays. */
  function ensure(): void {
    if (!bundleHost()) return;
    const found = readSmallFile(file, 256);
    if (found.kind === 'file' && parseHostInfo(found.bytes)) return;
    write(defaults());
  }

  function save(input: Data): HostInfoView {
    const keys = Object.keys(input);
    if (!keys.length || keys.some(key => key !== 'dev' && key !== 'channel') ||
        (input.dev !== undefined && typeof input.dev !== 'boolean') || (input.channel !== undefined && !isUpdateChannel(input.channel))) {
      throw new HttpError(400, '只能设置 dev（true 或 false）和更新频道（release、rc 或 dev）。');
    }
    if (!bundleHost()) throw new HttpError(409, '此主机没有主机镜像，无法选择更新频道。');
    const current = read();
    const dev = (input.dev as boolean | undefined) ?? current.dev;
    let channel = (input.channel as UpdateChannel | undefined) ?? current.channel;
    if (!dev && channel === 'dev') {
      if (input.channel === 'dev') throw new HttpError(409, '开发版频道只对开发版主机开放。');
      channel = 'rc';
    }
    write({ dev, channel });
    changed();
    return view();
  }

  // GET and POST {dev?, channel?}. Like every settings route it needs the host login cookie, which step agents never
  // hold, so a step agent can neither read nor change these choices; a POST is admitted as a write.
  const handle: RouteHandler = async (req, res, url, { verify }) => {
    if (url.pathname !== hostInfoRoute) return false;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (req.method === 'GET') {
      verify();
      json(res, 200, view());
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const input = await readJson(req, 1024);
    verify();
    const answer = save(input);
    verify();
    json(res, 200, answer);
    return true;
  };
  return { handle, view, ensure };
}
