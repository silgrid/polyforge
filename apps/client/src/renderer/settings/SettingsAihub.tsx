// 设置 › AIHub › 内置 AIHub › 详情 (a phone's AIHub › 连接): the host's built-in AIHub (polyforge#286 P1). pf runs it as the `default` Cell on localhost:8420
// inside the host; the page names it 「内置 AIHub」, lists it first with its state, shows its details and starts or stops
// it (a stop asks first). With no other AIHub and the built-in one never started, the page is the empty state
// 「此主机还没有 AIHub」. The status comes from GET /api/host/aihub (aihub-client.ts). While the host's quarantine holds a
// store a revert or a failed upgrade replaced (never deleted), one line says where it went (AHREV, owner D4).
//
// dev.31 (polyforge#286, OD-AR D-1–D-7): the details end in 「危险操作」 — 从快照恢复… (a snapshot to choose; the current
// data moves to quarantine), 删除数据… (type the host's name; data and snapshots move to quarantine, an empty AIHub for
// the same administrator) and 清空隔离区… (type the host's name; the entries listed when it opened are deleted for good).
// The quarantine line shows only for an entry newer than the one the owner saw (「知道了」, or their own restore or
// delete: client-state's aihubQuarantineSeen) and offers 「清理…」; a store the check after an unclean stop found damaged
// offers 从快照恢复… (or 删除数据… without a snapshot) where it says so.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { AihubQuarantine, AihubSnapshot, HostAihub } from '@polyforge/shared';
import { errorText } from '../../shared/contract.ts';
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import { dateMinute, formatBytes } from '../format.ts';
import { ConfirmActionDialog, Dialog, EmptyState, ErrorDetail, Field, toast, useConfirmAction } from '../ui/index.ts';
import type { HostAihubChange, HostAihubRead } from './aihub-client.ts';
import { Button, DangerZone, Help, Icon, LearnMore, PageHead, ReadState, Row, Section, StatusBadge, useSettingsAction } from './ui.tsx';
import type { BadgeTone } from './ui.tsx';
import './settings-aihub.css';

/** The list row's id: no Cell id can take it (Cell ids are [a-z0-9-]). */
export const builtinRowId = ':builtin';
export const builtinName = '内置 AIHub';
const builtinAddress = '仅主机内部 · localhost:8420';

const stateText: Record<HostAihub['state'], string> = {
  running: '运行中', starting: '启动中', stopped: '已停止', failed: '故障', disabled: '未启用', unknown: '状态未知',
};
const stateTone: Partial<Record<HostAihub['state'], BadgeTone>> = { running: 'blue', starting: 'amber', failed: 'red' };

/**
 * The badge of the built-in AIHub: an action under way first, then its state (the live read's, or the workspace index's
 * cached one).
 */
export function builtinBadge(hub: Pick<HostAihub, 'state' | 'pending'> | undefined): { text: string; tone?: BadgeTone } {
  if (!hub) return { text: stateText.unknown };
  if (hub.pending === 'start') return { text: '启动中', tone: 'amber' };
  if (hub.pending === 'stop') return { text: '正在停止', tone: 'amber' };
  if (hub.pending === 'restore') return { text: '正在恢复', tone: 'amber' };
  if (hub.pending === 'delete') return { text: '正在删除', tone: 'amber' };
  if (hub.pending === 'purge') return { text: '正在清空', tone: 'amber' };
  return { text: stateText[hub.state], tone: stateTone[hub.state] };
}

/** Whether the built-in AIHub runs or is meant to (a stop applies), as opposed to a start. */
const stoppable = (hub: HostAihub) => hub.enabled && (hub.state === 'running' || hub.state === 'starting' || hub.state === 'failed');

/** An image too old for the built-in AIHub: one line, the way to a newer one under 「了解更多」. */
function OutdatedNote() {
  return <div className="pf-settings-note" role="note">
    主机镜像过旧，不支持内置 AIHub，请先更新主机。
    <LearnMore>Mac 本机：安装新版 Polyforge 应用。Linux 主机：用新的主机安装包运行 <code>install-workstation.sh --upgrade</code>。</LearnMore>
  </div>;
}

/** Where the hub keeps its data, in the owner's words. */
function dataLocation(hub: HostAihub | undefined, local: boolean): ReactNode {
  if (hub?.dataPath) return <code>{hub.dataPath}</code>;
  return local ? '本机数据卷 · aihub/data' : '主机数据目录 · station/aihub/data';
}

const bytes = (value: number | undefined) => value === undefined ? '未知' : formatBytes(value);

const time = (value: string | undefined) => (value && dateMinute(value)) || (value ?? '');

/** The snapshots, newest first. */
const newestFirst = (hub: HostAihub) => [...hub.snapshots].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));

/** A snapshot as the page names it: when, and why it was taken. */
function snapshotLabel(snapshot: AihubSnapshot) {
  const why = snapshot.kind === 'upgrade' ? `升级前${snapshot.from && snapshot.to ? `（${snapshot.from} → ${snapshot.to}）` : ''}`
    : snapshot.kind === 'enable' ? '启用前' : snapshot.name;
  return `${time(snapshot.createdAt) || snapshot.name} · ${why}`;
}

function snapshotText(hub: HostAihub) {
  const latest = newestFirst(hub)[0];
  return latest ? snapshotLabel(latest) : '暂无';
}

/** The quarantine's newest entry, or undefined while it holds none. */
const newestQuarantine = (hub: HostAihub): AihubQuarantine | undefined =>
  [...hub.quarantine ?? []].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')).at(-1);

/**
 * The one line about quarantine, naming its newest store. Every entry there is a store a snapshot replaced (a revert
 * whose older pf could not read the data, a failed upgrade, a manual restore) or a delete moved.
 */
const quarantineText = (newest: AihubQuarantine) =>
  `恢复快照后（回退、升级失败或手动恢复），较新的工单、记忆已移到隔离区（${newest.name}），未删除。`;

/** The row at the top of the AIHub list. */
export function BuiltinRow({ hub, current, projects, onSelect }: {
  hub?: HostAihub; current: boolean; projects?: number; onSelect: () => void;
}) {
  const badge = builtinBadge(hub);
  return <button type="button" className="pf-settings-list-row pf-aihub-row" aria-pressed={current} onClick={onSelect}>
    <span className="pf-settings-tile" data-tone="neutral"><Icon name="computer" /></span>
    <span className="pf-settings-grow">{builtinName}
      <small>{builtinAddress}{projects === undefined ? '' : ` · ${projects} 个项目`}</small></span>
    <StatusBadge label={badge.text} tone={badge.tone} />
    {current && <Icon name="check" />}
  </button>;
}

/** 「运行」: 启动 or 停止 at the section head; a stop asks first (its confirm key is red: it pauses the hub's work, K5). */
function StartStop({ hub, read, connected }: { hub: HostAihub; read: HostAihubRead; connected: boolean }) {
  const action = useSettingsAction();
  const confirm = useConfirmAction();
  const stop = stoppable(hub);
  const busy = action.pending || Boolean(hub.pending);
  const outdated = hub.reason === 'launcher-outdated' && !hub.supported;
  const block = !connected ? '未连接主机。' : !hub.supported ? (outdated ? undefined : aihubReason('not-supervised'))
    : hub.state === 'unknown' ? '内置 AIHub 的状态未知，请刷新后再试。'
    : !stop && hub.identity === 'foreign' ? `默认连接指向 ${hub.defaultServer ?? '另一个 AIHub'}，改成命名 AIHub 后才能启动。` : undefined;
  const button = hub.pending
    // This page's own start or stop under way: one disabled button says which.
    ? <Button disabled>{hub.pending === 'start' ? '正在启动…' : '正在停止…'}</Button>
    : stop ? <Button disabled={busy || Boolean(block)} onClick={() => confirm.ask(true)}>停止</Button>
    : <Button kind="primary" disabled={busy || Boolean(block) || outdated} onClick={() => void action.run(() => read.change('start'))}>
      {action.pending ? '正在启动…' : '启动'}</Button>;
  return <Section title="运行" scope="host" actions={button}>
    <Help>{stop ? '停止后项目和工单暂不可用，数据保留。'
      : hub.state === 'stopped' ? '已停止，数据保留；启动后恢复项目和工单。'
      : '启动只属于你的 AIHub：你是管理员，数据只存此主机。'}</Help>
    {outdated && <OutdatedNote />}
    {block && <p className="pf-settings-note" role="note">{block}</p>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    <ConfirmActionDialog action={confirm} title="停止内置 AIHub？" confirmLabel="停止"
      onConfirm={() => read.change('stop')} points={['项目和工单暂不可用，数据保留。', '绑定它的工作空间暂时读不到项目。', '有工单在跑时会被拒绝，不做更改。']} />
  </Section>;
}

/** The reasons a failed hub's own data is the cause of: the page offers the way back at once. */
const dataFaults = new Set(['aihub-integrity-failed', 'aihub-restore-required', 'aihub-identity-mismatch']);

type DangerAction = { kind: 'restore' } | { kind: 'delete' } | { kind: 'purge'; names: string[]; bytes?: number };

/** The built-in AIHub's details (§7.1); `config` is the default Cell's concurrency and timeouts, when pf lists it. */
export function BuiltinDetails({ read, connected, local, config, hostName, seen, onSeen }: {
  read: HostAihubRead; connected: boolean; local: boolean; config?: ReactNode;
  /** The host's name as the page shows it: what a delete or a purge asks to type (OD-AR D-3, D-4). */
  hostName: string;
  /** The quarantine entry the owner has seen, and how 「知道了」 records one (client-state's aihubQuarantineSeen). */
  seen?: string; onSeen?: (name: string) => Promise<void>;
}) {
  const hub = read.data;
  const badge = builtinBadge(hub);
  const [danger, setDanger] = useState<DangerAction>();
  const [seenError, setSeenError] = useState<string>();
  const newest = hub && newestQuarantine(hub);
  const quarantine = newest && newest.name !== seen ? newest : undefined;
  const canAct = Boolean(hub && connected && hub.supported && !hub.pending && hub.state !== 'unknown');
  const see = (name: string) => {
    setSeenError(undefined);
    void onSeen?.(name).catch((failure: unknown) => setSeenError(errorText(failure)));
  };
  const openPurge = (current: HostAihub) => setDanger({ kind: 'purge', names: (current.quarantine ?? []).map(item => item.name),
    bytes: current.usage?.quarantineBytes });
  // The host names the aside of an own restore or delete that answered late (202): marked seen as one that answered in
  // time is (its dialog's done), so the owner's own action raises no quarantine line.
  const lateAside = hub?.aside;
  useEffect(() => {
    if (lateAside && lateAside !== seen) see(lateAside);
  }, [lateAside]); // eslint-disable-line react-hooks/exhaustive-deps -- once per aside the host names
  return <>
    <PageHead object title={builtinName} badge={{ label: badge.text, tone: badge.tone }} description="本机自带：个人项目和工单只存本机，不与团队 AIHub 互通。" />
    {!hub ? <ReadState loading={read.loading} error={read.loading ? undefined : '无法读取内置 AIHub 的状态。'} detail={read.error}
      what="内置 AIHub" onRetry={connected ? () => void read.refresh() : undefined} /> : <>
      <Section title="概况" scope="host">
        <Row label="管理员">{hub.admin ? `${hub.admin.displayName}${hub.admin.login ? `（${hub.admin.login}）` : ''}` : '首次启动时创建'}</Row>
        <Row label="地址">{builtinAddress}</Row>
        <Row label="数据位置" help={local && !hub.dataPath ? '导出数据时一并备份。' : undefined}>{dataLocation(hub, local)}</Row>
        <Row label="占用">{hub.usage ? `数据 ${bytes(hub.usage.dataBytes)} · 快照 ${bytes(hub.usage.snapshotBytes)}${hub.quarantine?.length
          ? ` · 隔离区 ${bytes(hub.usage.quarantineBytes)}` : ''}` : '未知'}</Row>
        <Row label="最近快照">{snapshotText(hub)}</Row>
        {quarantine && <div className="pf-aihub-quarantine" role="note">
          <span className="pf-aihub-quarantine-text">{quarantineText(quarantine)}</span>
          <span className="pf-aihub-quarantine-actions">
            <Button size="small" onClick={() => see(quarantine.name)}>知道了</Button>
            <Button size="small" disabled={!canAct} onClick={() => openPurge(hub)}>清理…</Button>
          </span>
          {seenError && <span className="pf-settings-error" role="alert">{seenError}</span>}
        </div>}
        {hub.checking && <p className="pf-settings-note" role="status">上次没有正常停止，正在检查数据库。</p>}
        {hub.notice && <p className="pf-settings-note" role="note">{aihubReason(hub.notice)}</p>}
        {(hub.state === 'failed' || hub.state === 'unknown') && hub.reason && <ErrorDetail className="pf-settings-error">{aihubReason(hub.reason)}</ErrorDetail>}
        {hub.state === 'failed' && hub.reason && dataFaults.has(hub.reason) && <div className="pf-aihub-recover">
          {hub.snapshots.length ? <Button size="small" disabled={!canAct} onClick={() => setDanger({ kind: 'restore' })}>从快照恢复…</Button>
            : hub.admin && <Button size="small" disabled={!canAct} onClick={() => setDanger({ kind: 'delete' })}>删除数据…</Button>}
          {!hub.snapshots.length && <Help>没有快照可用；要先抢救数据，请按主机文档手工处理。</Help>}
        </div>}
        {hub.log?.length ? <details className="pf-settings-learn-more pf-aihub-log" open={hub.state === 'failed'}>
          <summary>日志末尾（{hub.log.length} 行）</summary><pre>{hub.log.join('\n')}</pre>
        </details> : null}
        {hub.refused && <p className="pf-settings-error" role="alert">{aihubReason(hub.refused.code, hub.refused, hub.refused.action)}</p>}
      </Section>
      <StartStop hub={hub} read={read} connected={connected} />
    </>}
    {config}
    {hub && <BuiltinDanger hub={hub} canAct={canAct} onOpen={kind => kind === 'purge' ? openPurge(hub) : setDanger({ kind })} />}
    {hub && danger && <DangerDialog key={danger.kind} action={danger} hub={hub} read={read} hostName={hostName}
      onSeen={name => see(name)} onClose={() => setDanger(undefined)} />}
  </>;
}

/** 「危险操作」 at the end of the built-in AIHub's details: each row only while it has something to act on. */
function BuiltinDanger({ hub, canAct, onOpen }: { hub: HostAihub; canAct: boolean; onOpen: (kind: DangerAction['kind']) => void }) {
  const entries = hub.quarantine?.length ?? 0;
  if (!hub.snapshots.length && !hub.admin && !entries) return null;
  const freed = hub.usage?.quarantineBytes;
  return <DangerZone>
    {hub.snapshots.length > 0 && <Row label="从快照恢复" help="当前数据挪进隔离区；快照之后写入的工单、记忆不在其中。">
      <Button size="small" disabled={!canAct} onClick={() => onOpen('restore')}>从快照恢复…</Button>
    </Row>}
    {hub.admin && <Row label="删除数据" help="项目、工单、记忆和快照挪进隔离区，之后是空的 AIHub。">
      <Button size="small" disabled={!canAct} onClick={() => onOpen('delete')}>删除数据…</Button>
    </Row>}
    {entries > 0 && <Row label="清空隔离区" help={`永久删除 ${entries} 份旧数据${freed ? `，约释放 ${formatBytes(freed)}` : ''}，无法找回。`}>
      <Button size="small" disabled={!canAct} onClick={() => onOpen('purge')}>清空隔离区…</Button>
    </Row>}
  </DangerZone>;
}

/**
 * The confirm dialog of a restore, delete or purge. A restore asks which snapshot (the newest first, picked); a delete and
 * a purge ask to type the host's name before their red key works — a guard against a slip, not a security measure (the
 * host does not know the name the page gives it). ×, Esc and 取消 close it at any time: an action under way goes on and
 * a toast says how it ended. The owner's own restore or delete marks its quarantine entry seen.
 */
function DangerDialog({ action, hub, read, hostName, onSeen, onClose }: {
  action: DangerAction; hub: HostAihub; read: HostAihubRead; hostName: string; onSeen: (name: string) => void; onClose: () => void;
}) {
  const snapshots = newestFirst(hub);
  const [snapshot, setSnapshot] = useState(snapshots[0]?.name ?? '');
  const [typed, setTyped] = useState('');
  const run = useSettingsAction();
  const copy = action.kind === 'restore' ? {
    title: '从快照恢复内置 AIHub？', confirm: '恢复', pending: '正在恢复…', typed: false,
    points: ['当前数据挪进隔离区，不删除。', '快照之后写入的工单、记忆不在恢复后的数据里。', '有工单在跑时会被拒绝，不做更改。'],
  } : action.kind === 'delete' ? {
    title: '删除内置 AIHub 的数据？', confirm: '删除', pending: '正在删除…', typed: true,
    points: ['项目、工单、记忆和快照全部移出。', '原数据先挪进隔离区，清理前可找回。', '管理员不变；之后是一个空的 AIHub。'],
  } : {
    title: '清空隔离区？', confirm: '永久删除', pending: '正在删除…', typed: true,
    points: [`永久删除 ${action.names.length} 份旧数据${action.bytes ? `，约释放 ${formatBytes(action.bytes)}` : ''}。`, '删除后无法找回。'],
  };
  const ready = action.kind === 'restore' ? Boolean(snapshot) : action.kind === 'purge' ? action.names.length > 0 : true;
  const can = ready && !run.pending && (!copy.typed || typed === hostName);
  const change: HostAihubChange = action.kind === 'restore' ? { action: 'restore', snapshot }
    : action.kind === 'delete' ? { action: 'delete' } : { action: 'purge', names: action.names };
  function done(next: HostAihub) {
    if (next.aside) onSeen(next.aside);
    toast(next.pending ? `已开始${copy.confirm === '永久删除' ? '清空隔离区' : copy.confirm === '恢复' ? '从快照恢复' : '删除数据'}，完成后本页会更新。`
      : action.kind === 'restore' ? `已从快照恢复；原数据在隔离区（${next.aside ?? '—'}）。`
      : action.kind === 'delete' ? `已删除内置 AIHub 的数据；原数据在隔离区（${next.aside ?? '—'}）。`
      : `已清空隔离区（${action.names.length} 份）。`);
    onClose();
  }
  return <Dialog title={copy.title} size="small" onClose={onClose} onSubmit={() => {
    if (can) void run.run(async () => done(await read.act(change)));
  }} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind="danger" type="submit" disabled={!can}>{run.pending ? copy.pending : copy.confirm}</Button>
  </>}>
    <ul className="desktop-confirm-points">{copy.points.map(point => <li key={point}>{point}</li>)}</ul>
    {action.kind === 'restore' && <fieldset className="pf-aihub-snapshots" disabled={run.pending}>
      <legend>恢复哪一份快照</legend>
      {snapshots.map(item => <label key={item.name}>
        <input type="radio" name="pf-aihub-snapshot" value={item.name} checked={snapshot === item.name} onChange={() => setSnapshot(item.name)} />
        <span>{snapshotLabel(item)}</span>
      </label>)}
    </fieldset>}
    {copy.typed && <Field label={`输入主机名「${hostName}」以确认`}>
      <input value={typed} spellCheck={false} autoComplete="off" disabled={run.pending} maxLength={120}
        onChange={event => setTyped(event.target.value)} />
    </Field>}
    {run.error && <ErrorDetail className="pf-settings-error" detail={run.detail}>{run.error}</ErrorDetail>}
  </Dialog>;
}

/** §7.2: no AIHub at all — start the built-in one, or add an external one. */
export function AihubEmpty({ read, connected, addBlocked, onAdd }: {
  read: HostAihubRead; connected: boolean; addBlocked?: string;
  /** 「添加外部 AIHub」; none on a phone (polyforge#318: adding an AIHub is a desktop's). */
  onAdd?: () => void;
}) {
  const action = useSettingsAction();
  const supported = Boolean(read.data?.supported);
  return <section className="pf-aihub-empty" aria-label="此主机还没有 AIHub">
    <EmptyState icon={<Icon name="grid" />} title="此主机还没有 AIHub" actions={<>
      {supported && <Button kind="primary" disabled={!connected || action.pending} onClick={() => void action.run(() => read.change('start'))}>
        {action.pending ? '正在启动…' : '启动内置 AIHub'}</Button>}
      {onAdd && <Button disabled={!connected || Boolean(addBlocked)} onClick={onAdd}>添加外部 AIHub</Button>}
    </>}>
      {supported ? '启动内置 AIHub 管理自己的项目，或添加团队的外部 AIHub。' : '添加团队的外部 AIHub 后，就能在此主机领取工单。'}
    </EmptyState>
    {read.data?.reason === 'launcher-outdated' && <OutdatedNote />}
    {addBlocked && connected && <Help>{addBlocked}</Help>}
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
  </section>;
}
