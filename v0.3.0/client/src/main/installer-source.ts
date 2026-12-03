// Where 「新建 Docker 主机」 downloads the Linux host installer from: the installer of this app's own release (appRelease,
// channel.ts) on the channel the app comes from, as the channel's signed installer manifest names it
// (<root>/installer/manifest-<version>.json, plan-distribution v2 §4.2). The sha256 goes into the install command, so
// the server checks the bundle it downloads; the bundle pins the host and Caddy images by sha256 in turn (image.json).
import { HOST_VERSION, INSTALLER_DIR } from '../shared/workstation-install.ts';
import type { InstallerSource } from '../shared/client-app-bridge.ts';
import { CHANNEL, channelUrl, fetchEnvelope } from './channel.ts';
import type { Channel, ChannelFetch } from './channel.ts';

export type { InstallerSource };

/** A bundle larger than this is not an installer (the real one is about 15 kB). */
const maxInstaller = 64 * 1024 * 1024;

/**
 * The installer for `version` (this app's release, e.g. 0.3.0-dev.26): null without a release, for a version the
 * installer does not take (vX.Y.Z[-dev.N|-gmi.N]) or when the channel has no manifest for it (pruned). Throws for a
 * manifest that does not verify or does not describe that installer, or when the channel cannot be read.
 */
export async function installerSource(fetch: ChannelFetch, version: string | undefined,
  channel: Channel = CHANNEL): Promise<InstallerSource | null> {
  if (!version || !HOST_VERSION.test(`v${version}`)) return null;
  const payload = await fetchEnvelope(fetch, `installer/manifest-${version}.json`, { kind: 'installer', version }, channel);
  if (!payload) return null;
  const { file, size, sha256 } = payload;
  if (file !== `${INSTALLER_DIR}-v${version}.tar.gz` || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
      !Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > maxInstaller) {
    throw new Error('The installer manifest does not describe this installer.');
  }
  return { url: channelUrl(`installer/${file}`, channel), version: `v${version}`, sha256, size: size as number };
}
