// The channel this app reads (packages/host/src/channel.ts): the user picks one of the public channels
// (UPDATE_CHANNELS, saved in userData), a development client reads the internal dev channel alone; and the app's own
// release.
import * as fsPromises from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_UPDATE_CHANNEL, isUpdateChannel, releaseVersion, UPDATE_CHANNELS } from '@polyforge/contract';
import type { ChannelName, UpdateChannel } from '../shared/client-app-bridge.ts';
import { writePrivateAtomic } from './private-file.ts';

/** `{"schema":1,"channel":"<name>"}` in userData, mode 0600; absent or unreadable means no choice (effectiveChannel). */
export const CHANNEL_FILE = 'update-channel.json';

/** The saved channel choice, undefined without one; read synchronously once at start, before anything reads a channel. */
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

/** The channel the app reads: the saved one, else the default. */
export function effectiveChannel(saved: UpdateChannel | undefined): UpdateChannel {
  return saved ?? DEFAULT_UPDATE_CHANNEL;
}

/** The channel choices the settings page offers: the dev channel alone for a development app. */
export function channelChoices(devClient: boolean): ChannelName[] {
  return devClient ? ['dev'] : [...UPDATE_CHANNELS];
}

/** The channel the app reads for its own identity and saved choice. */
export function selectedChannel(devClient: boolean, saved: UpdateChannel | undefined): ChannelName {
  return devClient ? 'dev' : effectiveChannel(saved);
}

export async function saveChannelChoice(userData: string, channel: UpdateChannel): Promise<void> {
  await writePrivateAtomic(fsPromises, join(userData, CHANNEL_FILE), Buffer.from(`${JSON.stringify({ schema: 1, channel })}\n`, 'utf8'));
}

/**
 * This app's release: the version in Resources/release.json (scripts/package-mac.mjs writes it from the release's
 * PF_APP_RELEASE and seals it with the app). Undefined for a package without one, which has no update check.
 */
export function appRelease(resources: string): string | undefined {
  try {
    const path = join(resources, 'release.json');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return undefined;
    const version = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown } | null)?.version;
    return typeof version === 'string' && releaseVersion.test(version) ? version : undefined;
  } catch { return undefined; }
}
