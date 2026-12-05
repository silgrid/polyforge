// 设置 → Polyforge → AIHub: the host's built-in AIHub (polyforge#286 P1). pf runs it as the `default` Cell on
// localhost:8420 inside the host; the page names it 「内置 AIHub」, lists it first with its state, shows its details and
// starts or stops it (a stop asks first). With no other AIHub and the built-in one never started, the tab is the empty
// state 「此主机还没有 AIHub」. The status comes from GET /api/host/aihub (aihub-client.ts). While the host's quarantine
// holds a store a revert or a failed upgrade replaced (never deleted), one line says where it went (AHREV, owner D4).
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { HostAihub } from '@polyforge/shared';
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import { ConfirmDialog, EmptyState, ErrorDetail } from '../ui/index.ts';
import type { HostAihubRead } from './aihub-client.ts';
import { Button, Icon, SectionHead, useSettingsAction } from './ui.tsx';
import './settings-aihub.css';

/** The list row's id: no Cell id can take it (Cell ids are [a-z0-9-]). */
export const builtinRowId = ':builtin';
const builtinName = '内置 AIHub';
const builtinAddress = '仅主机内部 · localhost:8420';

const stateText: Record<HostAihub['state'], string> = {
  running: '运行中', starting: '启动中', stopped: '已停止', failed: '故障', disabled: '未启用', unknown: '状态未知',
};
const stateTone: Partial<Record<HostAihub['state'], string>> = { running: 'blue', starting: 'amber', failed: 'red' };

/**
 * The badge of the built-in AIHub: an action under way first, then its state (the live read's, or the workspace index's
 * cached one).
 */
export function builtinBadge(hub: Pick<HostAihub, 'state' | 'pending'> | undefined): { text: string; tone?: string } {
  if (!hub) return { text: stateText.unknown };
  if (hub.pending === 'start') return { text: '启动中', tone: 'amber' };
  if (hub.pending === 'stop') return { text: '正在停止', tone: 'amber' };
  return { text: stateText[hub.state], tone: stateTone[hub.state] };
}

/** Whether the built-in AIHub runs or is meant to (a stop applies), as opposed to a start. */
const stoppable = (hub: HostAihub) => hub.enabled && (hub.state === 'running' || hub.state === 'starting' || hub.state === 'failed');

/** Where the hub keeps its data, in the owner's words. */
function dataLocation(hub: HostAihub | undefined, local: boolean): ReactNode {
  if (hub?.dataPath) return <code>{hub.dataPath}</code>;
  return local ? '本机数据卷 · aihub/data，导出数据时一并备份' : '主机数据目录 · station/aihub/data';
}

function bytes(value: number | undefined) {
  if (value === undefined) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return `${unit ? amount.toFixed(amount < 10 ? 1 : 0) : amount} ${units[unit]}`;
}

function time(value: string | undefined) {
  const at = value ? new Date(value) : undefined;
  if (!at || Number.isNaN(at.getTime())) return value ?? '';
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function snapshotText(hub: HostAihub) {
  const latest = [...hub.snapshots].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
  if (!latest) return '暂无';
  const why = latest.kind === 'upgrade' ? `升级前${latest.from && latest.to ? `（${latest.from} → ${latest.to}）` : ''}`
    : latest.kind === 'enable' ? '启用前' : latest.name;
  return `${time(latest.createdAt) || latest.name} · ${why}`;
}

/**
 * The one line about quarantine, naming its newest store, or undefined while it holds none. Every entry there is a store
 * a snapshot replaced (a revert whose older pf could not read the data, a failed upgrade, a manual restore).
 */
function quarantineText(hub: HostAihub): string | undefined {
  const newest = [...hub.quarantine ?? []].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')).at(-1);
  return newest && `上次回退或升级失败时，已恢复升级前的快照；之后写入的工单、记忆移到了隔离区（${newest.name}），没有删除。`;
}

/** The row at the top of the AIHub list. */
export function BuiltinRow({ hub, current, projects, onSelect }: {
  hub?: HostAihub; current: boolean; projects?: number; onSelect: () => void;
}) {
  const badge = builtinBadge(hub);
  return <button type="button" className="pf-settings-list-row pf-aihub-row" aria-pressed={current} onClick={onSelect}>
    <span className="pf-settings-tile" data-tone="neutral"><Icon name="computer" /></span>
    <span className="pf-settings-grow">{builtinName}
      <small>{builtinAddress}{projects === undefined ? '' : ` · ${projects} 个项目`}</small></span>
    <span className="pf-settings-badge" data-tone={badge.tone}>{badge.text}</span>
    {current && <Icon name="check" />}
  </button>;
}

/** 启动 and 停止: a stop asks first. `onDone` after either answered. */
function StartStop({ hub, read, connected, local }: { hub: HostAihub; read: HostAihubRead; connected: boolean; local: boolean }) {
  const action = useSettingsAction();
  const [confirming, setConfirming] = useState(false);
  const stop = stoppable(hub);
  const busy = action.pending || Boolean(hub.pending);
  const block = !connected ? '未连接主机。' : !hub.supported ? aihubReason(hub.reason === 'launcher-outdated' ? hub.reason : 'not-supervised')
    : hub.state === 'unknown' ? '内置 AIHub 的状态未知，请刷新后再试。'
    : !stop && hub.identity === 'foreign' ? `默认连接已指向 ${hub.defaultServer ?? '另一个 AIHub'}，请先把它改成命名 AIHub，再启动内置 AIHub。` : undefined;
  return <section className="pf-settings-group pf-aihub-switch" aria-label={stop ? '停止内置 AIHub' : '启动内置 AIHub'}>
    <SectionHead title={stop ? '停止内置 AIHub' : '启动内置 AIHub'} actions={hub.pending
      // This page's own start or stop under way: one disabled button says which.
      ? <Button disabled>{hub.pending === 'start' ? '正在启动…' : '正在停止…'}</Button>
      : stop ? <Button disabled={busy || Boolean(block)} onClick={() => { action.clearError(); setConfirming(true); }}>
        {action.pending ? '正在停止…' : '停止'}</Button>
      : <Button kind="primary" disabled={busy || Boolean(block)} onClick={() => void action.run(() => read.change('start'))}>
        {action.pending ? '正在启动…' : '启动'}</Button>} />
    <p className="pf-settings-muted">{stop ? '停止后该 AIHub 的项目和工单暂不可用，数据保留，随时可以再启动。'
      : hub.state === 'stopped' ? '已停止，数据保留。启动后恢复项目和工单。'
      : '在这台主机上启动一个只属于你的 AIHub：管理员是你，项目和工单只保存在此主机。'}</p>
    {block && <p className="pf-settings-note" role="note">{block}</p>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {confirming && <ConfirmDialog title="停止内置 AIHub？" confirmLabel="停止" onCancel={() => setConfirming(false)} onConfirm={() => {
      setConfirming(false);
      void action.run(() => read.change('stop'));
    }} message={<ul className="pf-aihub-confirm">
      <li>该 AIHub 的项目和工单暂不可用，数据保留。</li>
      <li>工作空间里绑定它的项目暂时读不到；再启动后恢复。</li>
      <li>数据位置：{dataLocation(hub, local)}</li>
      <li>还有待办或运行中的工单时会被拒绝，不做任何更改。</li>
    </ul>} />}
  </section>;
}

/** The built-in AIHub's details (§7.1); `config` is the default Cell's concurrency and timeouts, when pf lists it. */
export function BuiltinDetails({ read, connected, local, config }: {
  read: HostAihubRead; connected: boolean; local: boolean; config?: ReactNode;
}) {
  const hub = read.data;
  const badge = builtinBadge(hub);
  return <>
    <SectionHead title={builtinName} actions={<span className="pf-settings-badge" data-tone={badge.tone}>{badge.text}</span>} />
    <p className="pf-settings-muted">此主机自带的 AIHub：你的个人项目、工单和记忆只保存在这里，与团队 AIHub 的数据互不相通。</p>
    {!hub ? <div className="pf-settings-read-state">
      {read.loading ? <p className="pf-settings-muted" role="status">正在读取内置 AIHub…</p>
        : <ErrorDetail className="pf-settings-error" detail={read.error}>无法读取内置 AIHub 的状态。</ErrorDetail>}
      {!read.loading && connected && <Button onClick={() => void read.refresh()}>重试</Button>}
    </div> : <>
      <dl className="pf-settings-info" aria-label="内置 AIHub 信息">
        <dt>状态</dt><dd>{badge.text}{hub.state === 'stopped' ? ' · 数据保留' : ''}</dd>
        <dt>管理员</dt><dd>{hub.admin ? `${hub.admin.displayName}${hub.admin.login ? `（${hub.admin.login}）` : ''}` : '首次启动时创建'}</dd>
        <dt>地址</dt><dd>{builtinAddress}</dd>
        <dt>数据位置</dt><dd>{dataLocation(hub, local)}</dd>
        <dt>占用</dt><dd>{hub.usage ? `数据 ${bytes(hub.usage.dataBytes)} · 快照 ${bytes(hub.usage.snapshotBytes)}` : '未知'}</dd>
        <dt>最近快照</dt><dd>{snapshotText(hub)}</dd>
      </dl>
      {quarantineText(hub) && <p className="pf-settings-note pf-aihub-quarantine" role="note">{quarantineText(hub)}</p>}
      {(hub.state === 'failed' || hub.state === 'unknown') && hub.reason && <div className="pf-aihub-failure" role="alert">
        <p>{aihubReason(hub.reason)}</p>
      </div>}
      {hub.log?.length ? <details className="pf-settings-config pf-aihub-log" open={hub.state === 'failed'}>
        <summary>日志末尾（{hub.log.length} 行）</summary><pre>{hub.log.join('\n')}</pre>
      </details> : null}
      {hub.refused && <p className="pf-settings-error" role="alert">{aihubReason(hub.refused.code, hub.refused)}</p>}
      <StartStop hub={hub} read={read} connected={connected} local={local} />
    </>}
    {config}
  </>;
}

/** §7.2: no AIHub at all — start the built-in one, or add an external one. */
export function AihubEmpty({ read, connected, addBlocked, onAdd }: {
  read: HostAihubRead; connected: boolean; addBlocked?: string; onAdd: () => void;
}) {
  const action = useSettingsAction();
  const supported = Boolean(read.data?.supported);
  return <section className="pf-aihub-empty" aria-label="此主机还没有 AIHub">
    <EmptyState icon={<Icon name="grid" />} title="此主机还没有 AIHub" actions={<>
      {supported && <Button kind="primary" disabled={!connected || action.pending} onClick={() => void action.run(() => read.change('start'))}>
        {action.pending ? '正在启动…' : '启动内置 AIHub'}</Button>}
      <Button disabled={!connected || Boolean(addBlocked)} onClick={onAdd}>添加外部 AIHub</Button>
    </>}>
      {supported ? '启动内置 AIHub，在这台主机上管理你自己的项目和工单；或添加团队的外部 AIHub。' : '添加团队的外部 AIHub 后，就能在这台主机上领取和管理工单。'}
    </EmptyState>
    {read.data?.reason === 'launcher-outdated' && <p className="pf-settings-note" role="note">{aihubReason('launcher-outdated')}</p>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
  </section>;
}
