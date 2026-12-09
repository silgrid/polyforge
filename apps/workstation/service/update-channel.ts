import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import { imageChannelFile, readImageChannel } from './supervisor.ts';
import type { RouteHandler } from './workspace-index.ts';

// 设置 › 主机 › 版本 「更新频道」: which channel the host's Bundle and image checks read. The choice is one line in
// <state>/components/update-channel; stage 0 (boot/CONTRACT.md §I6.2) and stage 1 (launcher/channel.mjs readChoice) read
// the same file, so its format must agree with theirs. Writing it installs nothing: the next check reads it. 开发版 is
// offered only to a host with a verified login to the official AIHub (dev-channel-eligibility.ts); a host that chose it
// and lost that login reads its image's channel (the supervisor asks the same question, launcher/supervise.mjs).

export const updateChannelRoute = '/api/settings/update-channel';
export const updateChannels = ['release', 'rc', 'dev'] as const;
export type UpdateChannel = typeof updateChannels[number];
const isUpdateChannel = (value: unknown): value is UpdateChannel => updateChannels.includes(value as UpdateChannel);

export type UpdateChannelView = {
  /** The channel the next check reads; null without a host image. */
  channel: string | null;
  /** The image's own channel (channel.json), what an absent choice means; null without a host image. */
  image: string | null;
  /**
   * What the owner may pick here: release and rc, dev too when the host is eligible; only the image's on an image pinned
   * to it; none without an image.
   */
  choices: string[];
};

export function createUpdateChannel({ state, channelFile = imageChannelFile, devEligible }: {
  state: string; channelFile?: string;
  /** The host's verified login to the official AIHub; a failure counts as no. */
  devEligible: () => Promise<boolean>;
}): { handle: RouteHandler; view: () => Promise<UpdateChannelView>; selected: () => Promise<UpdateChannel | undefined> } {
  const file = join(state, 'components', 'update-channel');
  // As launcher/channel.mjs imagePinsChannel (transition code, deleted with it): that image's stage 0 boots only its own channel.
  const pinned = () => existsSync(join(dirname(channelFile), 'dev-channel-pin.mjs'));

  function readChoice(): UpdateChannel | undefined {
    const found = readSmallFile(file, 16);
    const word = found.kind === 'file' ? /^([a-z]+)\n?$/.exec(found.bytes.toString('latin1'))?.[1] : undefined;
    return isUpdateChannel(word) ? word : undefined;
  }

  async function view(): Promise<UpdateChannelView> {
    const image = readImageChannel(channelFile);
    if (image?.format !== 'current') return { channel: null, image: null, choices: [] };
    if (pinned()) return { channel: image.channel, image: image.channel, choices: [image.channel] };
    const choices: string[] = await devEligible().catch(() => false) === true ? [...updateChannels] : ['release', 'rc'];
    const choice = readChoice();
    return { channel: choice && choices.includes(choice) ? choice : image.channel, image: image.channel, choices };
  }

  /** The owner's choice where it applies, else undefined (the image's channel holds). */
  const selected = async () => {
    const { channel, image, choices } = await view();
    return choices.length > 1 && channel !== image && isUpdateChannel(channel) ? channel : undefined;
  };

  async function write(input: Data): Promise<UpdateChannelView> {
    const { channel } = input;
    if (Object.keys(input).length !== 1 || !isUpdateChannel(channel)) throw new HttpError(400, '更新频道只能是 release、rc 或 dev。');
    const current = await view();
    let components = false;
    try { components = lstatSync(dirname(file)).isDirectory(); } catch { /* no Bundle state */ }
    if (!current.choices.length || !components) throw new HttpError(409, '此主机没有主机镜像，无法选择更新频道。');
    if (current.choices.length === 1 && channel !== current.image) {
      throw new HttpError(409, `此主机的镜像只支持 ${current.image} 频道，请先在「镜像版本」更新主机镜像。`);
    }
    if (!current.choices.includes(channel)) throw new HttpError(409, '开发版只对已登录官方 AIHub 的主机开放。');
    writeFileAtomic(file, `${channel}\n`);
    return await view();
  }

  // GET and POST {channel}. Like every settings route it needs the host login cookie, which step agents never hold,
  // so a step agent can neither read nor change the channel; a POST is admitted as a write.
  const handle: RouteHandler = async (req, res, url, { verify }) => {
    if (url.pathname !== updateChannelRoute) return false;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (req.method === 'GET') {
      verify();
      const answer = await view();
      verify();
      json(res, 200, answer);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const input = await readJson(req, 1024);
    verify();
    const answer = await write(input);
    verify();
    json(res, 200, answer);
    return true;
  };
  return { handle, view, selected };
}
