// Where 「升级…」 of a shared AIHub gets the new version from: the chosen channel's signed aihub pointer for the
// server's arch (<root>/aihub/<arch>/manifest.json), verified with the channel key this app carries. It names the
// AIHub's image archive (the same aihub executable as the Bundle's built-in AIHub; the release's gate 2 checks that)
// and its deploy package, by sha256 and size: the server downloads both and checks them before anything runs.
import type { AihubArch, AihubSource } from '../shared/aihub-upgrade.ts';
import { channelUrl, fetchEnvelope } from '@polyforge/host';
import type { Channel, ChannelFetch } from '@polyforge/host';

/**
 * The channel's newest shared AIHub for `arch`; the signature already vouches for every field. Throws for a pointer
 * that does not verify or when the channel cannot be read.
 */
export async function aihubSource(fetch: ChannelFetch, arch: AihubArch, channel: Channel): Promise<AihubSource> {
  const payload = await fetchEnvelope(fetch, `aihub/${arch}/manifest.json`, { kind: 'aihub' }, channel) as unknown as {
    version: string; file: string; sha256: string; size: number; imageId: string; manifestDigest: string;
    deploy: { file: string; sha256: string; size: number };
  };
  const at = (name: string) => channelUrl(`aihub/${arch}/${name}`, channel);
  return {
    version: payload.version, arch, imageId: payload.imageId, manifestDigest: payload.manifestDigest,
    archive: { url: at(payload.file), file: payload.file, sha256: payload.sha256, size: payload.size },
    deploy: { url: at(payload.deploy.file), file: payload.deploy.file, sha256: payload.deploy.sha256, size: payload.deploy.size },
  };
}
