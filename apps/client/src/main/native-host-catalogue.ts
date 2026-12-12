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
  envelope: Buffer;
  url: string;
}>;

/** Main process only: transport and pins come from the trusted composition root, not IPC or manifest data. */
export async function readNativeHostCatalogue<P extends Platform>(fetch: Parameters<typeof webFetch>[0],
  { channel, platform, clientVersion }: CatalogueSelection<P>, pinnedChannel = channelOf): Promise<NativeHostCandidate<P> | null> {
  if ((channel !== 'release' && channel !== 'rc') || (platform !== 'linux/amd64' && platform !== 'linux/arm64' && platform !== 'darwin/arm64') ||
      !parseReleasePayloadVersion(clientVersion)) throw new Error('Invalid native host catalogue selection.');

  const channels = channelsFrom(channel).map(name => {
    const pin = Object.freeze({ ...pinnedChannel(name) });
    const origin = new URL(pin.origin);
    if (pin.name !== name || pin.root !== `/channels/${name}` || origin.protocol !== 'https:' || origin.origin !== pin.origin) {
      throw new Error('Invalid native host catalogue channel.');
    }
    return pin;
  });
  const get = webFetch(async (url, init) => {
    const response = await fetch(url, init);
    if (response.redirected) throw new Error('Native host catalogue redirected.');
    return response;
  });

  const slug = platform.replace('/', '-');
  const series = `bundle/${slug}`;
  const candidates: NativeHostCandidate<P>[] = [];
  for (const pinned of channels) {
    const { status, body } = await get(channelUrl(`${series}/manifest.json`, pinned));
    if (status === 404) continue;
    if (status !== 200) throw new Error(`The native host catalogue answered HTTP ${status}.`);

    const envelope = Buffer.from(body);
    const payload = openEnvelope(envelope, { kind: 'native-host' }, pinned);
    const { version, minClient, sha256, published } = payload;
    const kind = parseReleasePayloadVersion(version)?.kind;
    const time = Date.parse(published);
    if (payload.schema !== 1 || Object.keys(payload).sort().join() !== 'channel,kind,minClient,platform,published,schema,sha256,version' ||
        payload.platform !== platform || (kind !== 'stable' && kind !== 'rc') ||
        typeof minClient !== 'string' || !parseReleasePayloadVersion(minClient) ||
        typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/.test(sha256) ||
        !Number.isFinite(time) || new Date(time).toISOString() !== published.replace(/Z$/, '.000Z')) {
      throw new Error('Invalid signed native host catalogue payload.');
    }

    const same = candidates.find(candidate => candidate.selection.version === version);
    if (same && (same.sha256 !== sha256 || same.selection.minClient !== minClient)) {
      throw new Error('Conflicting signed native host catalogue entries for one version.');
    }
    candidates.push(Object.freeze({ channel: pinned, selection: Object.freeze({ version, platform, minClient }), sha256, envelope,
      url: channelUrl(`${series}/${version}/polyforge-host-${version}-${slug}.tar`, pinned) }));
  }
  return candidates.filter(({ selection }) => compareReleaseVersions(clientVersion, selection.minClient) >= 0)
    .sort((a, b) => compareReleaseVersions(b.selection.version, a.selection.version))[0] ?? null;
}
