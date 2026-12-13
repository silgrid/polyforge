export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
/**
 * A proxy in front of the host service (Caddy, tailscale serve) answered `status` (502/503/504) without the host's JSON:
 * it could not reach it — the host restarting, or the network. The pages' own requests say the same (host-login.ts hostJson).
 */
export const hostUnavailableText = (status: number) => `主机服务暂时连不上（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`;

/** The request's own time ran out: the host may not have answered because the network is gone. */
export class TimedOut extends Error {}
/**
 * Whether a 401 says the host did nothing with the request, so the same request may go again after a new login: the
 * station answers 401 from its login check before any route runs (station.ts: the token check and authorizeRequest), a
 * write's with `accepted: false`. A write's 401 without it is never sent again. The pages' own requests use the same
 * rule (renderer/host-login.ts fetchWithLogin).
 */
export const untouched = (method: Method, payload: Record<string, unknown>) => method === 'GET' || payload.accepted === false;
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
