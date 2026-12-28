// The channel this app reads: the user picks a public one, a development client reads the internal dev channel alone.
import * as fsPromises from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_UPDATE_CHANNEL, isUpdateChannel, releaseVersion, UPDATE_CHANNELS } from '@polyforge/contract';
import type { ChannelName, UpdateChannel } from '../shared/client-app-bridge.ts';
import { writePrivateAtomic } from './private-file.ts';

/** `{"schema":1,"channel":"<name>"}`; absent or unreadable means no choice. */
export const CHANNEL_FILE = 'update-channel.json';

/** Read synchronously once at start, before anything reads a channel. */
export function readChannelChoice(userData: string): UpdateChannel | undefined {
  try {
    const path = join(userData, CHANNEL_FILE);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 1024) return undefined;
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    return value && typeof value === 'object' && Object.keys(value).sort().join() === 'channel,schema' && value.schema === 1 &&
      isUpdateChannel(value.channel) ? value.channel : undefined;
  } catch { return undefined; }
}

export function effectiveChannel(saved: UpdateChannel | undefined): UpdateChannel {
  return saved ?? DEFAULT_UPDATE_CHANNEL;
}

export function channelChoices(devClient: boolean): ChannelName[] {
  return devClient ? ['dev'] : [...UPDATE_CHANNELS];
}

export function selectedChannel(devClient: boolean, saved: UpdateChannel | undefined): ChannelName {
  return devClient ? 'dev' : effectiveChannel(saved);
}

export async function saveChannelChoice(userData: string, channel: UpdateChannel): Promise<void> {
  await writePrivateAtomic(fsPromises, join(userData, CHANNEL_FILE), Buffer.from(`${JSON.stringify({ schema: 1, channel })}\n`, 'utf8'));
}

/** Written by scripts/package-mac.mjs and sealed with the app; undefined for a package without one, which has no update check. */
export function appRelease(resources: string): string | undefined {
  try {
    const path = join(resources, 'release.json');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return undefined;
    const version = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown } | null)?.version;
    return typeof version === 'string' && releaseVersion.test(version) ? version : undefined;
  } catch { return undefined; }
}
