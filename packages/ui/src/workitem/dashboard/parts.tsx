// The AIHub 大盘's small shared parts: 「去设置 ›」, a later-release placeholder, a read's gap, a row's tags.
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { DashboardGap, Row } from '@polyforge/contract';
import { usePhone } from '@polyforge/ui/kit/browser';
import type { HostError } from '@polyforge/ui/kit/browser';
import { FailureReason } from '@polyforge/ui/kit/components';
import { Button, ErrorDetail } from '@polyforge/ui/kit/components';
import { itemNumber, itemTitle } from './model.ts';

/**
 * The 设置 pages and targets the dashboard's 「去设置 ›」 jumps name. ui-workitem cannot import ui/settings's
 * SettingsPage/SettingsTarget (arch.tsv); these mirror the members the jumps use, and the shell's own openSettings
 * (the wider ui/settings types) stays structurally assignable at its call site.
 */
export type SettingsOpenPage = 'cells' | 'projects' | 'workspaces' | 'users';
export type SettingsOpenTarget = { cell?: string; focus?: 'key'; project?: string };

/** Where a 「去设置 ›」 goes (v1 §8, v2 §10): the selected AIHub's connection or key, a project, 工作空间, 用户. */
export type Jump = { to: 'aihub' } | { to: 'key' } | { to: 'project'; project?: string } | { to: 'workspaces' } | { to: 'users' };

/** What 「去设置 ›」 needs from the page: the AIHub it names and how to open 设置 (on a phone too, since dev.30). */
export type SettingsJumps = {
  profile?: string;
  open: (page: SettingsOpenPage, target?: SettingsOpenTarget) => void;
};
export const SettingsJumpContext = createContext<SettingsJumps>({ open: () => {} });

function place(jump: Jump, profile: string | undefined): { label: string; page: SettingsOpenPage; target: SettingsOpenTarget } {
  const cell = profile ? { cell: profile } : {};
  switch (jump.to) {
    case 'aihub': return { label: 'AIHub', page: 'cells', target: cell };
    case 'key': return { label: 'AIHub（更换密钥）', page: 'cells', target: { ...cell, focus: 'key' } };
    case 'project': return { label: '项目', page: 'projects', target: { ...cell, ...(jump.project ? { project: jump.project } : {}) } };
    case 'workspaces': return { label: '工作空间', page: 'workspaces', target: {} };
    case 'users': return { label: '用户', page: 'users', target: cell };
  }
}

/** 「去设置 › 项目」: opens 设置 at that place — its page and, there, the AIHub, project or field the jump names. */
export function SettingsJump({ jump, label }: { jump: Jump; label?: string }) {
  const { profile, open } = useContext(SettingsJumpContext);
  const phone = usePhone();
  // A phone keeps the AIHub's connection and key; 项目, 工作空间 and 用户 are a desktop's (polyforge#318).
  if (phone && jump.to !== 'aihub' && jump.to !== 'key') return null;
  const where = place(jump, profile);
  return <button type="button" className="dash-link" onClick={() => open(where.page, where.target)}>{label ?? `去设置 › ${where.label}`}</button>;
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
export function ReadError({ error, retry, what }: { error: HostError; retry?: () => void; what?: string }) {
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
