import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { DashboardGap, Row } from '@polyforge/contract';
import { usePhone } from '@polyforge/ui/kit/browser';
import type { HostError } from '@polyforge/ui/kit/browser';
import { FailureReason } from '@polyforge/ui/kit/components';
import type { SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import { itemNumber, itemTitle } from './model.ts';

export type Jump = { to: 'aihub' } | { to: 'key' } | { to: 'project'; project?: string } | { to: 'workspaces' } | { to: 'users' };

export type SettingsJumps = {
  profile?: string;
  open: (page: SettingsPage, target?: SettingsTarget) => void;
};
export const SettingsJumpContext = createContext<SettingsJumps>({ open: () => {} });

function place(jump: Jump, profile: string | undefined): { label: string; page: SettingsPage; target: SettingsTarget } {
  const cell = profile ? { cell: profile } : {};
  switch (jump.to) {
    case 'aihub': return { label: 'AIHub', page: 'cells', target: cell };
    case 'key': return { label: 'AIHub（更换密钥）', page: 'cells', target: { ...cell, focus: 'key' } };
    case 'project': return { label: '项目', page: 'projects', target: { ...cell, ...(jump.project ? { project: jump.project } : {}) } };
    case 'workspaces': return { label: '工作空间', page: 'workspaces', target: {} };
    case 'users': return { label: '用户', page: 'users', target: cell };
  }
}

export function SettingsJump({ jump, label }: { jump: Jump; label?: string }) {
  const { profile, open } = useContext(SettingsJumpContext);
  const phone = usePhone();
  if (phone && jump.to !== 'aihub' && jump.to !== 'key') return null;
  const where = place(jump, profile);
  return <button type="button" className="dash-link" onClick={() => open(where.page, where.target)}>{label ?? `去设置 › ${where.label}`}</button>;
}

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

export function Metric({ label, value, caption, to, tone }: {
  label: string; value: string; caption?: ReactNode; to?: () => void; tone?: 'amber' | 'red';
}) {
  return <section className="dash-metric" aria-label={label}>
    <h3>{label}</h3>
    {to ? <button type="button" className="dash-metric-value" data-tone={tone} title="在「执行」中查看" onClick={to}>{value}</button>
      : <strong className="dash-metric-value" data-tone={tone}>{value}</strong>}
    {caption && <p className="dash-metric-caption">{caption}</p>}
  </section>;
}

export function Tag({ tone = 'neutral', children }: { tone?: 'neutral' | 'amber' | 'red' | 'blue' | 'green'; children: ReactNode }) {
  return <span className="dash-tag" data-tone={tone}>{children}</span>;
}

export function ItemName({ row }: { row: Pick<Row, 'slug' | 'project' | 'goal'> }) {
  return <><span className="dash-ref">{itemNumber(row)}</span><span className="dash-title">{itemTitle(row)}</span></>;
}
