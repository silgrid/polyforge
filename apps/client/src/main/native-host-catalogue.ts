import { compareReleaseVersions, parseReleasePayloadVersion } from '@polyforge/shared';
import { channelOf, channelsFrom, channelUrl, openEnvelope, webFetch, type Channel } from './channel.ts';

export type NativeHostSelection = Readonly<{ version: string; platform: 'linux/amd64' | 'linux/arm64'; minClient: string }>;
type Platform = NativeHostSelection['platform'] | 'darwin/arm64';
type CatalogueSelection<P extends Platform> = Readonly<{
  channel: 'release' | 'rc';
  platform: P;
  clientVersion: string;
}>;

export type NativeHostCandidate<P extends Platform = NativeHostSelection['platform']> = Readonly<{
  channel: Readonly<Channel>;
  selection: Readonly<{ version: string; platform: P; minClient: string }>;
  sha256: string;
  url: string;
}>;

/** The newest signed host bundle this client can manage, from the selected channel and the steadier ones; 404 skips a channel. */
export async function readNativeHostCatalogue<P extends Platform>(fetch: Parameters<typeof webFetch>[0],
  { channel, platform, clientVersion }: CatalogueSelection<P>, pinnedChannel = channelOf): Promise<NativeHostCandidate<P> | null> {
  const get = webFetch(fetch);
  const slug = platform.replace('/', '-');
  const series = `bundle/${slug}`;
  const candidates: NativeHostCandidate<P>[] = [];
  for (const pinned of channelsFrom(channel).map(pinnedChannel)) {
    const { status, body } = await get(channelUrl(`${series}/manifest.json`, pinned));
    if (status === 404) continue;
    if (status !== 200) throw new Error(`The native host catalogue answered HTTP ${status}.`);
    const payload = openEnvelope(Buffer.from(body), { kind: 'native-host' }, pinned);
    const { version, minClient, sha256 } = payload;
    const kind = parseReleasePayloadVersion(version)?.kind;
    if (payload.schema !== 1 || payload.platform !== platform || (kind !== 'stable' && kind !== 'rc') ||
        typeof minClient !== 'string' || !parseReleasePayloadVersion(minClient) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('Invalid signed native host catalogue payload.');
    }
    candidates.push({ channel: pinned, selection: { version, platform, minClient }, sha256,
      url: channelUrl(`${series}/${version}/polyforge-host-${version}-${slug}.tar`, pinned) });
  }
  return candidates.filter(({ selection }) => compareReleaseVersions(clientVersion, selection.minClient) >= 0)
    .sort((a, b) => compareReleaseVersions(b.selection.version, a.selection.version))[0] ?? null;
}
