import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../../packages/contract/src/index.ts';
import { channelsFrom } from '@polyforge/contract';
import { channelOf, channelUrl, newestOnChannels, webFetch, type Channel } from './channel.ts';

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
  const slug = platform.replace('/', '-');
  const series = `bundle/${slug}`;
  const found = await newestOnChannels(webFetch(fetch), channelsFrom(channel).map(pinnedChannel), `${series}/manifest.json`, 'native-host',
    ({ schema, platform: of, version, minClient, sha256 }) => {
      const kind = parseReleasePayloadVersion(version)?.kind;
      if (schema !== 1 || of !== platform || (kind !== 'stable' && kind !== 'rc') ||
          typeof minClient !== 'string' || !parseReleasePayloadVersion(minClient) ||
          typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error('Invalid signed native host catalogue payload.');
      }
      return compareReleaseVersions(clientVersion, minClient) >= 0;
    });
  if (!found) return null;
  const { payload: { version, minClient, sha256 }, channel: pinned } = found;
  return { channel: pinned, selection: { version, platform, minClient: minClient as string }, sha256: sha256 as string,
    url: channelUrl(`${series}/${version}/polyforge-host-${version}-${slug}.tar`, pinned) };
}
