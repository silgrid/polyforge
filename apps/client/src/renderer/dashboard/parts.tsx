// The AIHub 大盘's small shared parts: 「去设置 ›」, a later-release placeholder, a read's gap, a row's tags.
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { DashboardGap, Row } from '../../shared/dashboard.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { settingsPath } from '../settings/terms.ts';
import type { SettingsPage, SettingsTarget } from '../settings/types.ts';
import { Button, ErrorDetail } from '../ui/index.ts';
import { itemNumber, itemTitle, laterText } from './model.ts';
import type { Later } from './model.ts';
import type { DashboardReadError } from './reads.ts';

/** Where a 「去设置 ›」 goes (v1 §8, v2 §10): the selected AIHub's connection or key, a project, 工作空间, 用户. */
export type Jump = { to: 'aihub' } | { to: 'key' } | { to: 'project'; project?: string } | { to: 'workspaces' } | { to: 'users' };

/** What 「去设置 ›」 needs from the page: the AIHub it names, how to open 设置, and whether this device has 设置 at all. */
export type SettingsJumps = {
  profile?: string;
  open: (page: SettingsPage, target?: SettingsTarget) => void;
  /** A phone app has no 设置 yet (v2 §10): each jump is a sentence saying where to go on a computer. */
  phone: boolean;
};
export const SettingsJumpContext = createContext<SettingsJumps>({ open: () => {}, phone: false });

function place(jump: Jump, profile: string | undefined): { label: string; path: string[]; page: SettingsPage; target: SettingsTarget } {
  const cell = profile ? { cell: profile } : {};
  switch (jump.to) {
    case 'aihub': return { label: 'AIHub', path: ['AIHub', '连接'], page: 'cells', target: cell };
    case 'key': return { label: 'AIHub（更换密钥）', path: ['AIHub', '连接'], page: 'cells', target: { ...cell, focus: 'key' } };
    case 'project': return { label: '项目', path: ['AIHub', '项目'], page: 'projects', target: { ...cell, ...(jump.project ? { project: jump.project } : {}) } };
    case 'workspaces': return { label: '工作空间', path: ['工作空间'], page: 'workspaces', target: {} };
    case 'users': return { label: '用户', path: ['AIHub', '用户'], page: 'users', target: cell };
  }
}

/**
 * 「去设置 › 项目」: opens 设置 at that place; on a phone, 「请在电脑上打开 设置 › AIHub › 项目」 — or nothing, for a jump
 * that is only a shortcut (`shortcut`).
 */
export function SettingsJump({ jump, label, shortcut }: { jump: Jump; label?: string; shortcut?: boolean }) {
  const { profile, open, phone } = useContext(SettingsJumpContext);
  const where = place(jump, profile);
  if (phone) return shortcut ? null : <span className="dash-settings-hint">请在电脑上打开 {settingsPath(...where.path)}</span>;
  return <button type="button" className="dash-link" onClick={() => open(where.page, where.target)}>{label ?? `去设置 › ${where.label}`}</button>;
}

/** A number the dashboard does not have yet: 「—」 and 「vX 起提供 · 原因」 (v2 §4), in a dashed box. */
export function LaterValue({ what, later }: { what?: string; later: Later }) {
  return <div className="dash-later">
    {what && <span className="dash-later-what">{what}</span>}
    <span className="dash-later-value" aria-label={what ? `${what}：暂无` : '暂无'}>—</span>
    <small>{laterText(later)}</small>
  </div>;
}

/** A part of an answer the host could not read: its sentence, pf's one-line cause and 「复制详情」, and 「重试」. */
export function GapNote({ gap, retry }: { gap: DashboardGap; retry?: () => void }) {
  if (!gap.unavailable && !gap.reason) return null;
  return <div className="dash-note" data-tone="error">
    <p role="alert">{gap.unavailable ?? '部分数据没有读到。'}</p>
    {gap.reason && <FailureReason failure={{ reason: gap.reason, detail: gap.detail }} />}
    {retry && <Button size="small" onClick={retry}>重试</Button>}
  </div>;
}

/** A read that failed outright: the host's sentence (its longer words under 「详情」) and 「重试」. */
export function ReadError({ error, retry, what }: { error: DashboardReadError; retry?: () => void; what?: string }) {
  return <div className="dash-note" data-tone="error">
    <ErrorDetail detail={error.detail}>{what ? `${what}：${error.message}` : error.message}</ErrorDetail>
    {retry && <Button size="small" onClick={retry}>重试</Button>}
  </div>;
}

export function Loading({ what }: { what: string }) {
  return <p className="dash-loading" role="status">正在读取{what}…</p>;
}

export function Tag({ tone = 'neutral', children }: { tone?: 'neutral' | 'amber' | 'red' | 'blue' | 'green'; children: ReactNode }) {
  return <span className="dash-tag" data-tone={tone}>{children}</span>;
}

/** A work item's reference and title, as every list writes it. */
export function ItemName({ row }: { row: Pick<Row, 'slug' | 'project' | 'goal'> }) {
  return <><span className="dash-ref">{itemNumber(row)}</span><span className="dash-title">{itemTitle(row)}</span></>;
}
