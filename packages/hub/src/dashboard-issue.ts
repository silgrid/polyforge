import type { DashboardIssue } from '@polyforge/contract';

export type DashboardReadIssue = DashboardIssue | { reason: 'old' };

const keyRejectedError = 'AIHub 拒绝了此主机保存的密钥。';

export function hubReadIssue(input: {
  code?: string;
  unavailable: string;
  detail?: string;
}): DashboardReadIssue {
  const { code, unavailable, detail } = input;
  if (code === 'HTTP-404' || code === 'HTTP-405') return { reason: 'old' };
  const rejected = /^[A-Z]+-401$/.test(code ?? '');
  return {
    reason: rejected ? 'keyRejected' : 'unavailable',
    error: rejected ? keyRejectedError : unavailable,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}
