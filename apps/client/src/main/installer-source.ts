// Where 「新建 Docker 主机」 downloads the Linux host installer from: the installer of this app's own release (appRelease,
// channel.ts) on the first of the app's channels that has it (an app updated from a steadier channel's newest), as
// that channel's signed installer manifest names it
// (<root>/installer/manifest-<version>.json, plan-distribution v2 §4.2). The sha256 goes into the install command, so
// the server checks the bundle it downloads; the bundle pins the host and Caddy images by sha256 in turn (image.json).
import type { ChannelPayload } from '@polyforge/shared';
import { hostVersion, INSTALLER_DIR } from '../shared/workstation-install.ts';
import type { InstallerSource } from '../shared/client-app-bridge.ts';
import { channelUrl, fetchEnvelope } from './channel.ts';
import type { Channel, ChannelFetch } from './channel.ts';

export type { InstallerSource };

/** A bundle larger than this is not an installer (the real one is about 15 kB). */
const maxInstaller = 64 * 1024 * 1024;

/**
 * The installer for `version` (this app's release): null without a release, for a version the
 * installer does not take (hostVersion) or when none of `channels` has a manifest for it (pruned). Throws for a
 * manifest that does not verify or does not describe that installer, or when a channel cannot be read.
 */
export async function installerSource(fetch: ChannelFetch, version: string | undefined,
  channels: Channel[]): Promise<InstallerSource | null> {
  if (!version || !hostVersion(`v${version}`)) return null;
  for (const channel of channels) {
    const payload = await fetchEnvelope(fetch, `installer/manifest-${version}.json`, { kind: 'installer', version }, channel);
    if (payload) return described(payload, channel);
  }
  return null;
}

/**
 * The channel's newest installer (<root>/installer/manifest.json): what Settings → 主机 →「升级镜像」 runs with
 * --upgrade on an installed host (owner 2026-12-03). Null when the channel has none; throws as installerSource does.
 */
export async function latestInstallerSource(fetch: ChannelFetch, channel: Channel): Promise<InstallerSource | null> {
  const payload = await fetchEnvelope(fetch, 'installer/manifest.json', { kind: 'installer' }, channel);
  if (!payload) return null;
  if (!hostVersion(`v${payload.version}`)) throw new Error('The installer manifest names a version the installer cannot take.');
  return described(payload, channel);
}

/** The installer a verified payload describes: its own file name, sha256 and size. */
function described(payload: ChannelPayload, channel: Channel): InstallerSource {
  const { file, size, sha256, version } = payload;
  if (file !== `${INSTALLER_DIR}-v${version}.tar.gz` || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
      !Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > maxInstaller) {
    throw new Error('The installer manifest does not describe this installer.');
  }
  return { url: channelUrl(`installer/${file}`, channel), version: `v${version}`, sha256, size: size as number };
}
