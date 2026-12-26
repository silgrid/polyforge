import { channelsFrom, clientMinVersion, compareReleaseVersions, isDevVersion } from '@polyforge/contract';
import { channelOf, channelUrl, newestOnChannels, webFetch, type Channel } from '@polyforge/host';
import type { ChannelName } from '../shared/client-app-bridge.ts';

export type NativeHostSelection = Readonly<{ version: string; platform: 'linux/amd64' | 'linux/arm64'; minClient: string }>;
type Platform = NativeHostSelection['platform'] | 'darwin/arm64';
type CatalogueSelection<P extends Platform> = Readonly<{
  channel: ChannelName;
  platform: P;
  clientVersion: string;
}>;

export type NativeHostCandidate<P extends Platform = NativeHostSelection['platform']> = Readonly<{
  channel: Readonly<Channel>;
  selection: Readonly<{ version: string; platform: P; minClient: string }>;
  sha256: string;
  url: string;
}>;

/** The newest signed host bundle this client can manage, from the selected channel and the steadier ones; a development
 * client reads only the dev channel, and a non-development client never reads it. 404 skips a channel. */
export async function readNativeHostCatalogue<P extends Platform>(fetch: Parameters<typeof webFetch>[0],
  { channel, platform, clientVersion }: CatalogueSelection<P>, pinnedChannel = channelOf): Promise<NativeHostCandidate<P> | null> {
  const slug = platform.replace('/', '-');
  const series = `bundle/${slug}`;
  const devClient = isDevVersion(clientVersion);
  const names = devClient ? ['dev' as const] : channel === 'dev' ? [] : channelsFrom(channel);
  const clientMin = clientMinVersion(clientVersion);
  const found = await newestOnChannels(webFetch(fetch), names.map(pinnedChannel), `${series}/manifest.json`, 'native-host',
    // The signature vouches for the payload; the minimum decides whether this client can manage it.
    ({ minClient }) => compareReleaseVersions(clientMin, clientMinVersion(minClient as string)) >= 0);
  if (!found) return null;
  const { payload: { version, minClient, sha256 }, channel: pinned } = found;
  return { channel: pinned, selection: { version, platform, minClient: minClient as string }, sha256: sha256 as string,
    url: channelUrl(`${series}/${version}/polyforge-host-${version}-${slug}.tar`, pinned) };
}
