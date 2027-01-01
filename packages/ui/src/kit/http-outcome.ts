export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const hostUnavailableText = (status: number) => `主机服务暂时无法连接（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`;

/** A write's 401 without `accepted: false` is never sent again: it may have run. */
export const untouched = (method: Method, payload: Record<string, unknown>) => method === 'GET' || payload.accepted === false;
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
