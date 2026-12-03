// The image layer of the two-layer update (owner 2026-12-03) as the page reads it: GET /api/host/image (the facts, no
// network) and GET /api/host/image/check (the channel's newest image and the verdict), workstation/service/host-image.ts.
// Never with a query string: every host route refuses one (400) — dev.26's banner read was lost exactly so.
import { fetchWithLogin } from '../host-login.ts';

export const hostImagePath = '/api/host/image';
export const hostImageCheckPath = '/api/host/image/check';

export type HostImageFacts =
  | { kind: 'base'; version: string; level: number; platform: string; stage0: number }
  | { kind: 'legacy'; version: string | null }
  | { kind: 'none' };
export type HostImageView = { image: HostImageFacts; host: { platform: 'mac' | 'linux'; dataDir: string | null } };
export type ImageUpdateReason = 'legacy' | 'base-level' | 'stage0' | 'security';
export type HostImageCheck = HostImageView & {
  latest: { version: string; release: string; level: number; stage0: number; security: boolean;
    installer?: { url: string; sha256: string; file: string } } | null;
  update: { available: boolean; reasons: ImageUpdateReason[] };
  bundle: { latest: string; requiredBase: number | null; blocked: string | null } | null;
  /** A legacy image whose channel read failed: the migration is due all the same; why the installer is unknown. */
  channelError?: string;
};

const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const reasons = new Set<ImageUpdateReason>(['legacy', 'base-level', 'stage0', 'security']);

function facts(value: unknown): HostImageFacts | undefined {
  if (!isRecord(value)) return;
  if (value.kind === 'base' && typeof value.version === 'string' && version.test(value.version) && positive(value.level) &&
      typeof value.platform === 'string' && positive(value.stage0)) {
    return { kind: 'base', version: value.version, level: value.level, platform: value.platform, stage0: value.stage0 };
  }
  if (value.kind === 'legacy' && (value.version === null || (typeof value.version === 'string' && version.test(value.version)))) {
    return { kind: 'legacy', version: value.version as string | null };
  }
  if (value.kind === 'none') return { kind: 'none' };
}

export function hostImageViewOf(value: unknown): HostImageView | undefined {
  if (!isRecord(value) || !isRecord(value.host)) return;
  const image = facts(value.image);
  const { platform, dataDir } = value.host;
  if (!image || (platform !== 'mac' && platform !== 'linux') || (dataDir !== null && typeof dataDir !== 'string')) return;
  return { image, host: { platform, dataDir } };
}

export function hostImageCheckOf(value: unknown): HostImageCheck | undefined {
  const view = hostImageViewOf(value);
  if (!view || !isRecord(value) || !isRecord(value.update) || typeof value.update.available !== 'boolean' ||
      !Array.isArray(value.update.reasons) || !value.update.reasons.every(reason => reasons.has(reason))) return;
  let latest: HostImageCheck['latest'] = null;
  if (value.latest !== null) {
    const l = value.latest;
    if (!isRecord(l) || typeof l.version !== 'string' || !version.test(l.version) || typeof l.release !== 'string' ||
        !version.test(l.release) || !positive(l.level) || !positive(l.stage0) ||
        typeof l.security !== 'boolean') return;
    const installer = isRecord(l.installer) && typeof l.installer.url === 'string' && l.installer.url.startsWith('https://') &&
      typeof l.installer.sha256 === 'string' && /^[0-9a-f]{64}$/.test(l.installer.sha256) && typeof l.installer.file === 'string'
      ? { url: l.installer.url, sha256: l.installer.sha256, file: l.installer.file } : undefined;
    latest = { version: l.version, release: l.release, level: l.level, stage0: l.stage0, security: l.security, ...(installer && { installer }) };
  }
  let bundle: HostImageCheck['bundle'] = null;
  if (isRecord(value.bundle) && typeof value.bundle.latest === 'string' && version.test(value.bundle.latest)) {
    bundle = { latest: value.bundle.latest, requiredBase: positive(value.bundle.requiredBase) ? value.bundle.requiredBase : null,
      blocked: typeof value.bundle.blocked === 'string' ? value.bundle.blocked : null };
  }
  const channelError = isRecord(value.channelError) && typeof value.channelError.message === 'string' ? value.channelError.message : undefined;
  return { ...view, latest, update: { available: value.update.available, reasons: value.update.reasons as ImageUpdateReason[] }, bundle,
    ...(channelError && { channelError }) };
}

/** One GET; a refusal throws the host's own sentence. Undefined for a host without the route (404: before dev.27). */
async function read<T>(path: string, parse: (value: unknown) => T | undefined, signal?: AbortSignal): Promise<T | undefined> {
  const response = await fetchWithLogin(path, { signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (response.status === 404) return undefined;
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new Error(isRecord(body) && typeof body.error === 'string' ? body.error : `主机请求失败（HTTP ${response.status}）。`);
  }
  const parsed = parse(body);
  if (!parsed) throw new Error('主机返回的镜像信息无效。');
  return parsed;
}

export const readHostImage = (signal?: AbortSignal) => read(hostImagePath, hostImageViewOf, signal);
export const checkHostImage = (signal?: AbortSignal) => read(hostImageCheckPath, hostImageCheckOf, signal);
