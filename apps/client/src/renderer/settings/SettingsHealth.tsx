import { useState } from 'react';
import type { HostAihub } from '@polyforge/shared';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { formatDuration } from '../format.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import { usePhone } from '../mobile-shell.ts';
import { usePoll } from '../poll.ts';
import { ConfirmDialog } from '../ui/Dialog.tsx';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { hostAihubOf } from './aihub-client.ts';
import { navPage } from './nav.tsx';
import { initLanes, laneInitText } from '../workflow-client.ts';
import { healthCall, systemPackagesCall } from './health-client.ts';
import type { HealthRun, PruneTarget, SystemPackagesView } from './health-client.ts';
import { healthCounts, healthRows, healthSections, healthStatusText, phoneRows } from './health-rows.ts';
import type { HealthAction, HealthPart, HealthRow, HealthStatus } from './health-rows.ts';
import { checkHostImage } from './host-image-client.ts';
import type { HostImageCheck } from './host-image-client.ts';
import { readHostRemote } from './remote-client.ts';
import { readContainers } from './SettingsContainers.tsx';
import type { SettingsCell, SettingsPage, SettingsTarget } from './types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, ReadState, Section, StatusBadge } from './ui.tsx';
import type { BadgeTone } from './ui.tsx';
import './settings-health.css';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › 主机 › 健康检查 (dev.31 HEALTH, owner 12-05; rc.1 #310 readable, owner 12-06): 「开始检查」 has the shown host
 * run the Bundle's `pf --json doctor`, ask its download origins, read its state volume's disk and its umask and try the
 * container network once (GET/POST /api/host/health, workstation/service/host-health.ts); beside it the page reads the states other
 * settings pages read from their own routes (系统软件包, 主机镜像, 内置 AIHub, 容器引擎, 对外访问). health-rows.ts makes
 * the rows; the page shows them in 5 classes, a class with something to do open, its 正常 and 未检查 rows folded to one
 * line each. A row says one sentence with its fix — a page to open, a command to copy, 清理 (doctor's own prune, after a
 * confirmation), 全部重装, 加入清单 — doctor's words under 「原文」, a row of tools one part per tool with its own fix.
 * A phone lists only 需要处理 and 提醒 with the pages to go to. The page never checks on its own: the last check (kept by
 * the host until it restarts) shows until the next one.
 */

type Components = {
  packages?: SystemPackagesView; image?: HostImageCheck; imageError?: string; aihub?: HostAihub;
  containers?: { state: string; enabled: boolean; message?: string }; remote?: { state: string; enabled: boolean; reason?: string };
};
const tones: Record<HealthStatus, BadgeTone | undefined> = { fail: 'red', warn: 'amber', pass: 'green', skip: undefined };
/** The doctor row each prune is about (health-rows.ts doctorTable). */
const pruneRows: Record<PruneTarget, { name: string; title: string }> = {
  scratch: { name: 'workspace scratch', title: '临时目录' }, capsules: { name: 'capsule retention', title: '胶囊保留' },
  rebuildables: { name: 'rebuildable artifacts', title: '可重建产物' },
};
type Act = (action: HealthAction, row: HealthRow) => Promise<boolean | void>;

/** A route's view, or undefined when the host has no such route (404) or the read failed (that page shows why). */
async function quietly<T>(read: () => Promise<T | undefined>): Promise<T | undefined> {
  try { return await read(); } catch { return undefined; }
}

async function readComponents(signal?: AbortSignal): Promise<Components> {
  const [packages, image, aihub, containers, remote] = await Promise.all([
    quietly(() => systemPackagesCall(undefined, signal)),
    checkHostImage(signal).then(found => ({ found }), (error: unknown) => connectionLost(error) ? {} : { error: errorText(error) }),
    quietly(async () => hostAihubOf(await hostJson('/api/host/aihub', { signal }))),
    quietly(async () => readContainers(await hostJson('/api/host/containers', { signal }))),
    quietly(() => readHostRemote(signal)),
  ]);
  return { ...(packages ? { packages } : {}), ...('found' in image && image.found ? { image: image.found } : {}),
    ...('error' in image ? { imageError: image.error } : {}), ...(aihub ? { aihub } : {}), ...(containers ? { containers } : {}),
    ...(remote ? { remote } : {}) };
}

function RowDetail({ text }: { text: string }) {
  const [copied, setCopied] = useState<boolean>();
  return <details className="desktop-error-detail pf-settings-health-detail">
    <summary>原文</summary><pre>{text}</pre>
    <span className="desktop-error-copy">
      <button type="button" onClick={() => void copyText(text).then(() => setCopied(true), () => setCopied(false))}>复制</button>
      <span aria-live="polite">{copied === undefined ? '' : copied ? '已复制' : '无法复制，请手动选择文字。'}</span>
    </span>
  </details>;
}

function RowAction({ action, row, busy, onAct }: { action: HealthAction; row: HealthRow; busy: boolean; onAct: Act }) {
  const [said, setSaid] = useState('');
  return <span className="pf-settings-health-action">
    <Button size="small" disabled={busy && action.kind !== 'open' && action.kind !== 'copy'} onClick={() => void onAct(action, row).then(done => {
      if (action.kind === 'copy') setSaid(done ? '已复制' : '无法复制');
    })}>{action.label}</Button>
    {said && <span className="pf-settings-muted" aria-live="polite">{said}</span>}
  </span>;
}

/** A phone offers no way to a page it does not show (polyforge#318, nav.tsx desktopOnly). */
const offered = (action: HealthAction | undefined, phone: boolean): action is HealthAction =>
  action !== undefined && !(phone && action.kind === 'open' && navPage(action.page)?.desktopOnly);

function PartItem({ part, row, busy, phone, onAct }: { part: HealthPart; row: HealthRow; busy: boolean; phone: boolean; onAct: Act }) {
  return <li className="pf-settings-health-part" role="group" aria-label={part.title} data-status={part.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[part.status]} tone={tones[part.status]} />
      <span>{part.title}</span>
      {offered(part.action, phone) && <RowAction action={part.action} row={row} busy={busy} onAct={onAct} />}
    </div>
    <p>{part.summary}</p>
  </li>;
}

function HealthItem({ row, busy, phone, onAct }: { row: HealthRow; busy: boolean; phone: boolean; onAct: Act }) {
  return <li className="pf-settings-card pf-settings-health-row" role="group" aria-label={row.title} data-status={row.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[row.status]} tone={tones[row.status]} />
      <strong>{row.title}</strong>
      {row.connection && <span className="pf-settings-muted">{row.connection}</span>}
      {offered(row.action, phone) && <RowAction action={row.action} row={row} busy={busy} onAct={onAct} />}
    </div>
    <p>{row.summary}</p>
    {row.parts && row.parts.length > 0 && <ul className="pf-settings-health-parts" aria-label={`${row.title}：逐项`}>
      {row.parts.map(part => <PartItem key={part.id} part={part} row={row} busy={busy} phone={phone} onAct={onAct} />)}
    </ul>}
    {!phone && row.detail && row.detail !== row.summary && <RowDetail text={row.detail} />}
  </li>;
}

/** One class: its rows to look at, then its 正常 and 未检查 rows folded (shown as they are in a class with nothing to do). */
function HealthClass({ title, rows, counts, open, keep, busy, onAct }: {
  title: string; rows: HealthRow[]; counts: Record<HealthStatus, number>; open: boolean; keep: (row: HealthRow) => boolean;
  busy: boolean; onAct: Act;
}) {
  const item = (row: HealthRow) => <HealthItem key={row.id} row={row} busy={busy} phone={false} onAct={onAct} />;
  const shown = open ? rows.filter(row => row.status === 'fail' || row.status === 'warn' || keep(row)) : rows.filter(row => row.status !== 'skip');
  const fold = (status: 'pass' | 'skip') => {
    const folded = rows.filter(row => row.status === status && !shown.includes(row));
    return folded.length > 0 && <details className="pf-settings-health-fold">
      <summary>{`${folded.length} 项${healthStatusText[status]}`}</summary>
      <ul className="pf-settings-health-list" aria-label={`${title}：${healthStatusText[status]}`}>{folded.map(item)}</ul>
    </details>;
  };
  const said = (['fail', 'warn', 'pass', 'skip'] as const).filter(status => counts[status]).map(status => `${counts[status]} 项${healthStatusText[status]}`);
  return <details className="pf-settings-health-group" aria-label={title} open={open}>
    <summary><strong>{title}</strong><span className="pf-settings-muted">{said.join(' · ')}</span></summary>
    <ul className="pf-settings-health-list" aria-label={title}>{shown.map(item)}</ul>
    {fold('pass')}
    {fold('skip')}
  </details>;
}

export function SettingsHealth({ connected, cells, navigate }: {
  connected: boolean; cells?: readonly SettingsCell[]; navigate: (page: SettingsPage, target?: SettingsTarget) => void;
}) {
  const phone = usePhone();
  const [run, setRun] = useState<HealthRun>();
  const [read, setRead] = useState<'loading' | 'done' | 'absent'>('loading');
  const [readError, setReadError] = useState('');
  const [components, setComponents] = useState<Components>({});
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const [pruning, setPruning] = useState<{ action: Extract<HealthAction, { kind: 'prune' }>; row: HealthRow }>();
  const running = run?.state === 'running';
  const reinstalling = components.packages?.job?.state === 'running';

  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load());
  async function load(signal?: AbortSignal) {
    try {
      const next = await healthCall(undefined, signal);
      if (signal?.aborted) return;
      // The first read with a check, and every check's end, read the other pages' states again — before the check shows,
      // and not on the poll's signal, which a check's end aborts (it stops the poll).
      const refresh = next && (read === 'loading' || (running && next.state !== 'running'));
      const found = refresh ? await readComponents() : undefined;
      setRun(next);
      setRead('done');
      setReadError('');
      if (found) setComponents(found);
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HostError && error.status === 404) setRead('absent');
      else if (connectionLost(error)) lost();
      else setReadError(errorText(error));
    }
  }
  usePoll(signal => connected ? load(signal) : undefined, connected && running ? 1000 : undefined, [connected, running]);
  // 全部重装 running: its row follows it.
  usePoll(async signal => {
    const packages = await quietly(() => systemPackagesCall(undefined, signal));
    if (packages && !signal.aborted) setComponents(current => ({ ...current, packages }));
  }, connected && reinstalling ? 1500 : undefined, [connected, reinstalling], false);

  /** 开始检查, or 清理 confirmed (doctor's prune, as a new check). */
  async function start(target?: PruneTarget) {
    if (pending) return;
    setPending(target ? 'prune' : 'run');
    setFailure(undefined);
    try {
      const [next, found] = await Promise.all([healthCall(target ? { action: 'prune', target } : { action: 'run' }), readComponents()]);
      setRun(next);
      setComponents(found);
    } catch (error) {
      setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally {
      setPending(undefined);
      setPruning(undefined);
    }
  }

  async function cancel() {
    if (pending) return;
    setPending('cancel');
    try { setRun(await healthCall({ action: 'cancel' })); }
    catch (error) { setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined }); }
    finally { setPending(undefined); }
  }

  async function act(action: HealthAction, row: HealthRow): Promise<boolean | void> {
    if (action.kind === 'open') return navigate(action.page, action.target);
    if (action.kind === 'copy') return copyText(action.text).then(() => true, () => false);
    if (action.kind === 'prune') return setPruning({ action, row });
    if (pending) return;
    setPending(action.kind);
    setFailure(undefined);
    if (action.kind === 'init-lanes') {
      try {
        const done = await initLanes();
        if (done.needed) setFailure({ reason: '初始化车道没有全部完成。', detail: laneInitText(done).join('\n') });
      } catch (error) {
        setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
      } finally { setPending(undefined); }
      return void start();
    }
    try {
      const packages = await systemPackagesCall(action.kind === 'adopt' ? { action: 'adopt', names: action.names } : { action: 'reinstall' });
      setComponents(current => ({ ...current, packages }));
    } catch (error) {
      setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally { setPending(undefined); }
  }

  const connections = new Map((cells ?? []).map(cell => [cell.id, cell.name]));
  const rows = run ? healthRows({ doctor: run.doctor, origins: run.origins, disk: run.disk, containerNetwork: run.containerNetwork,
    umask: run.umask, connections, ...components }) : [];
  const counts = healthCounts(rows);
  const busy = Boolean(pending) || reinstalling || running;
  const pruned = run?.prune && run.state === 'done' ? pruneRows[run.prune] : undefined;
  const keep = (row: HealthRow) => Boolean(pruned && row.id.startsWith(`doctor:${pruned.name}:`));
  const listed = phone ? phoneRows(rows) : [];

  return <section className="pf-settings-health" aria-label="健康检查">
    <PageHead title="健康检查" description="检查此主机：pf doctor 的各项检查、各组件的状态、磁盘、容器网络和下载源。"
      actions={connected && read === 'done' ? running
        ? <Button size="small" disabled={pending === 'cancel'} onClick={() => void cancel()}>取消</Button>
        : <Button size="small" kind="primary" icon={<Icon name="check" />} disabled={Boolean(pending)} aria-busy={pending === 'run' || undefined}
          onClick={() => void start()}>开始检查</Button> : undefined} />
    {!connected && <Empty>未连接主机</Empty>}
    {connected && read === 'loading' && <ReadState loading={!readError} error={readError} what="健康检查" onRetry={() => void load()} />}
    {connected && read === 'absent' && <p className="pf-settings-env-issue" role="note">此主机的版本还没有健康检查，请先更新主机。</p>}
    {connected && read === 'done' && <>
      {readError && <p className="pf-settings-error" role="status">无法读取检查结果，正在重试。</p>}
      {!run && <Empty>还没有检查过。点「开始检查」检查此主机。</Empty>}
      {running && <p role="status">{run.prune ? `正在清理「${pruneRows[run.prune].title}」并检查…` : '正在检查…'}（{formatDuration(run.elapsedMs)}）</p>}
      {run && !running && <p className="pf-settings-muted" role="status">
        {`上次检查：${new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}，用时 ${formatDuration(run.elapsedMs)}`}
        {run.state === 'cancelled' ? '，已取消。' : '。'}</p>}
      {pruned && <p role="note">{`这次检查清理了「${pruned.title}」，删掉的路径见它的原文。`}</p>}
      {run?.state === 'failed' && run.error && <ErrorDetail className="pf-settings-error" detail={run.detail}>{run.error}</ErrorDetail>}
      {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
      {rows.length > 0 && <p className="pf-settings-health-counts" role="status" aria-label="检查结果">
        {`${counts.fail} 项需要处理 · ${counts.warn} 项提醒 · ${counts.pass} 项正常 · ${counts.skip} 项未检查`}</p>}
      {phone && rows.length > 0 && (listed.length
        ? <ul className="pf-settings-health-list" aria-label="需要处理和提醒">
          {listed.map(row => <HealthItem key={row.id} row={row} busy={busy} phone onAct={act} />)}</ul>
        : <Empty>没有需要处理或提醒的项。</Empty>)}
      {!phone && healthSections(rows).map(section => <HealthClass key={`${run?.id}:${section.group}`} title={section.title} rows={section.rows}
        counts={section.counts} open={section.open || section.rows.some(keep)} keep={keep} busy={busy} onAct={act} />)}
    </>}
    {pruning && <ConfirmDialog title={`清理${pruning.row.title}？`} confirmLabel="清理" danger busy={pending === 'prune'}
      message={<>
        <p>{pruning.action.confirm}</p>
        {/* doctor prunes every connection's at once: each connection's row of this check, in doctor's words (sizes in them). */}
        <ul className="pf-settings-health-confirm-detail" aria-label="将清理的各连接">
          {rows.filter(row => row.id.startsWith(`doctor:${pruneRows[pruning.action.target].name}:`)).map(row =>
            <li key={row.id}>{`${row.connection ? `${row.connection}：` : ''}${row.detail ?? row.summary}`}</li>)}
        </ul>
      </>}
      onConfirm={() => void start(pruning.action.target)} onCancel={() => setPruning(undefined)} />}
  </section>;
}
