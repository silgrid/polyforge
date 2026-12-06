// Where 「升级…」 of a shared AIHub (polyforge#302) gets the new version from: the channel's signed aihub pointer for the
// server's arch (<root>/aihub/<arch>/manifest.json), verified with the channel key this app carries. It names the
// AIHub's image archive (the same aihub executable as the Bundle's built-in AIHub; the release's gate 2 checks that)
// and its deploy package, by sha256 and size: the server downloads both and checks them before anything runs.
import { AIHUB_VERSION } from '../shared/aihub-upgrade.ts';
import type { AihubArch, AihubSource } from '../shared/aihub-upgrade.ts';
import { CHANNEL, channelUrl, fetchEnvelope } from './channel.ts';
import type { Channel, ChannelFetch } from './channel.ts';

/** An image archive larger than this is not an AIHub image (the real one is well under 200 MB). */
const maxArchive = 2 * 1024 * 1024 * 1024;
/** A deploy package larger than this is not one (deploy.sh and deploy/sql: about 100 kB). */
const maxDeploy = 64 * 1024 * 1024;
const sha256 = /^[0-9a-f]{64}$/;
const digest = /^sha256:[0-9a-f]{64}$/;

const sized = (value: unknown, max: number) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;

/**
 * The channel's newest shared AIHub for `arch`; null when the channel has no aihub series (a channel before beta.1).
 * Throws for a pointer that does not verify or does not describe that arch's AIHub, or when the channel cannot be read.
 */
export async function aihubSource(fetch: ChannelFetch, arch: AihubArch, channel: Channel = CHANNEL): Promise<AihubSource | null> {
  const payload = await fetchEnvelope(fetch, `aihub/${arch}/manifest.json`, { kind: 'aihub' }, channel);
  if (!payload) return null;
  const { version, platform, file, size, imageId, manifestDigest } = payload;
  const deploy = payload.deploy as Record<string, unknown> | undefined;
  if (!AIHUB_VERSION.test(version) || platform !== `linux/${arch}` || file !== `polyforge-aihub-${version}-${arch}.tar.zst` ||
      typeof payload.sha256 !== 'string' || !sha256.test(payload.sha256) || !sized(size, maxArchive) ||
      typeof imageId !== 'string' || !digest.test(imageId) || typeof manifestDigest !== 'string' || !digest.test(manifestDigest) ||
      !deploy || typeof deploy !== 'object' || deploy.file !== `polyforge-aihub-deploy-${version}.tar.gz` ||
      typeof deploy.sha256 !== 'string' || !sha256.test(deploy.sha256) || !sized(deploy.size, maxDeploy)) {
    throw new Error('The AIHub manifest does not describe this AIHub.');
  }
  const at = (name: string) => channelUrl(`aihub/${arch}/${name}`, channel);
  return {
    version, arch, imageId, manifestDigest,
    archive: { url: at(file), file, sha256: payload.sha256, size: size as number },
    deploy: { url: at(deploy.file), file: deploy.file, sha256: deploy.sha256, size: deploy.size as number },
  };
}
