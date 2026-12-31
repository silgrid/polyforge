import type { DashboardGap } from '@polyforge/contract';
import type { HostError } from './host-login.ts';
import { FailureReason } from './ReadFailure.tsx';
import { Button, ErrorDetail } from './ui/index.ts';
import './read-notes.css';

export function GapNote({ gap, retry }: { gap: DashboardGap; retry?: () => void }) {
  if (!gap.unavailable && !gap.reason) return null;
  return <div className="dash-note" data-tone="error">
    <p role="alert">{gap.unavailable ?? '部分数据没有读到。'}</p>
    {gap.reason && <FailureReason failure={{ reason: gap.reason, detail: gap.detail }} />}
    {retry && <Button size="small" onClick={retry}>重试</Button>}
  </div>;
}

export function ReadError({ error, retry, what }: { error: HostError; retry?: () => void; what?: string }) {
  return <div className="dash-note" data-tone="error">
    <ErrorDetail detail={error.detail}>{what ? `${what}：${error.message}` : error.message}</ErrorDetail>
    {retry && <Button size="small" onClick={retry}>重试</Button>}
  </div>;
}

export function Loading({ what }: { what: string }) {
  return <p className="dash-loading" role="status">正在读取{what}…</p>;
}
