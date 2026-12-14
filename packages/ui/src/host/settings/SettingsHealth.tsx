import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { copyText } from '@polyforge/ui/kit/browser';
import { formatDuration } from '@polyforge/ui/kit/browser';
import { connectionLost, HostError } from '@polyforge/ui/kit/browser';
import { usePhone } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { ErrorDetail } from '@polyforge/ui/kit/components';
import { healthCall } from './health-client.ts';
import type { HealthRun } from './health-client.ts';
import { healthCounts, healthRows, healthSections, healthStatusText, phoneRows } from './health-view.ts';
import type { HealthAction, HealthPart, HealthRow, HealthStatus, LinuxSandboxHealth } from './health-view.ts';
import type { SettingsCell, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import { Button, Empty, failureDetail, Icon, PageHead, ReadState, Section, StatusBadge } from '@polyforge/ui/kit/components';
import type { BadgeTone } from '@polyforge/ui/kit/components';
import './settings-health.css';
import { useReadAgain } from '@polyforge/ui/kit/browser';

/*
 * 设置 › 主机 › 健康检查: 「开始检查」 has the shown host run `pf --json doctor`, read its services, Tailscale, download
 * origins, disks and umask (GET/POST /api/host/health, packages/host/src/host-health.ts), and in the Linux app its own
 * computer's AppArmor state (the readLinuxSandbox prop, polyforgeClient.linuxSandbox). health-view.ts makes the rows; the
 * page shows them in 2 blocks, 主机 and 工作空间, a block with something to do open, its 正常 and 未检查 rows folded to one
 * line each. A row says one sentence with its fix — a page to open or a command to copy — doctor's words under 「原文」, a
 * row of tools one part each with its own fix. A phone lists only 需要处理 and 提醒 with the pages to go to (a fix that
 * opens a page the phone does not show is left out, by the desktopOnly prop). The page never checks on its own: the
 * last check (kept by the host until it restarts) shows until the next one.
 */

const tones: Record<HealthStatus, BadgeTone | undefined> = { fail: 'red', warn: 'amber', pass: 'green', skip: undefined };
type Act = (action: HealthAction) => Promise<boolean | void>;
/** Which pages a phone does not show, from the desktop's navigation (nav.tsx): a fix that opens one stays on the desktop. */
export type DesktopOnly = (page: SettingsPage) => boolean;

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

function RowAction({ action, onAct }: { action: HealthAction; onAct: Act }) {
  const [said, setSaid] = useState('');
  return <span className="pf-settings-health-action">
    <Button size="small" onClick={() => void onAct(action).then(done => {
      if (action.kind === 'copy') setSaid(done ? '已复制' : '无法复制');
    })}>{action.label}</Button>
    {said && <span className="pf-settings-muted" aria-live="polite">{said}</span>}
  </span>;
}

/** A phone offers no way to a page it does not show (polyforge#318, nav.tsx desktopOnly). */
const offered = (action: HealthAction | undefined, phone: boolean, desktopOnly: DesktopOnly): action is HealthAction =>
  action !== undefined && !(phone && action.kind === 'open' && desktopOnly(action.page));

function PartItem({ part, phone, onAct, desktopOnly }: { part: HealthPart; phone: boolean; onAct: Act; desktopOnly: DesktopOnly }) {
  return <li className="pf-settings-health-part" role="group" aria-label={part.title} data-status={part.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[part.status]} tone={tones[part.status]} />
      <span>{part.title}</span>
      {offered(part.action, phone, desktopOnly) && <RowAction action={part.action} onAct={onAct} />}
    </div>
    <p>{part.summary}</p>
  </li>;
}

function HealthItem({ row, phone, onAct, desktopOnly }: { row: HealthRow; phone: boolean; onAct: Act; desktopOnly: DesktopOnly }) {
  return <li className="pf-settings-card pf-settings-health-row" role="group" aria-label={row.title} data-status={row.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[row.status]} tone={tones[row.status]} />
      <strong>{row.title}</strong>
      {row.connection && <span className="pf-settings-muted">{row.connection}</span>}
      {offered(row.action, phone, desktopOnly) && <RowAction action={row.action} onAct={onAct} />}
    </div>
    <p>{row.summary}</p>
    {row.parts && row.parts.length > 0 && <ul className="pf-settings-health-parts" aria-label={`${row.title}：逐项`}>
      {row.parts.map(part => <PartItem key={part.id} part={part} phone={phone} onAct={onAct} desktopOnly={desktopOnly} />)}
    </ul>}
    {!phone && row.detail && row.detail !== row.summary && <RowDetail text={row.detail} />}
  </li>;
}

/** One block: its rows to look at, then its 正常 and 未检查 rows folded (shown as they are in a block with nothing to do). */
function HealthClass({ title, rows, counts, open, onAct, desktopOnly }: {
  title: string; rows: HealthRow[]; counts: Record<HealthStatus, number>; open: boolean; onAct: Act; desktopOnly: DesktopOnly;
}) {
  const item = (row: HealthRow) => <HealthItem key={row.id} row={row} phone={false} onAct={onAct} desktopOnly={desktopOnly} />;
  const shown = open ? rows.filter(row => row.status === 'fail' || row.status === 'warn') : rows.filter(row => row.status !== 'skip');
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

export function SettingsHealth({ connected, cells, navigate, desktopOnly, readLinuxSandbox }: {
  connected: boolean; cells?: readonly SettingsCell[]; navigate: (page: SettingsPage, target?: SettingsTarget) => void;
  /** Which pages a phone does not show (the desktop's nav.tsx): a fix that opens one stays on the desktop. */
  desktopOnly: DesktopOnly;
  /**
   * The Linux app's own computer's sandbox state and the command that installs its AppArmor profile (the desktop's
   * shared/linux-sandbox.ts), read once on mount; undefined without the app's bridge, and a failed read shows no row.
   */
  readLinuxSandbox?: () => Promise<LinuxSandboxHealth | undefined>;
}) {
  const phone = usePhone();
  const [run, setRun] = useState<HealthRun>();
  const [read, setRead] = useState<'loading' | 'done' | 'absent'>('loading');
  const [readError, setReadError] = useState('');
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const [linuxSandbox, setLinuxSandbox] = useState<LinuxSandboxHealth>();
  useEffect(() => { void readLinuxSandbox?.().then(setLinuxSandbox, () => undefined); }, []);
  const running = run?.state === 'running';

  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load());
  async function load(signal?: AbortSignal) {
    try {
      const next = await healthCall(undefined, signal);
      if (signal?.aborted) return;
      setRun(next);
      setRead('done');
      setReadError('');
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HostError && error.status === 404) setRead('absent');
      else if (connectionLost(error)) lost();
      else setReadError(errorText(error));
    }
  }
  usePoll(signal => connected ? load(signal) : undefined, connected && running ? 1000 : undefined, [connected, running]);

  async function start() {
    if (pending) return;
    setPending('run');
    setFailure(undefined);
    try { setRun(await healthCall({ action: 'run' })); }
    catch (error) { setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined }); }
    finally { setPending(undefined); }
  }

  async function cancel() {
    if (pending) return;
    setPending('cancel');
    try { setRun(await healthCall({ action: 'cancel' })); }
    catch (error) { setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined }); }
    finally { setPending(undefined); }
  }

  async function act(action: HealthAction): Promise<boolean | void> {
    if (action.kind === 'open') return navigate(action.page, action.target);
    return copyText(action.text).then(() => true, () => false);
  }

  const connections = new Map((cells ?? []).map(cell => [cell.id, cell.name]));
  const rows = run ? healthRows({ ...run, connections, ...(linuxSandbox ? { linuxSandbox } : {}) }) : [];
  const counts = healthCounts(rows);
  const listed = phone ? phoneRows(rows) : [];

  return <section className="pf-settings-health" aria-label="健康检查">
    <PageHead title="健康检查" description="检查此主机：pf doctor 的各项检查、主机服务、磁盘和下载源。"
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
      {running && <p role="status">正在检查…（{formatDuration(run.elapsedMs)}）</p>}
      {run && !running && <p className="pf-settings-muted" role="status">
        {`上次检查：${new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}，用时 ${formatDuration(run.elapsedMs)}`}
        {run.state === 'cancelled' ? '，已取消。' : '。'}</p>}
      {run?.state === 'failed' && run.error && <ErrorDetail className="pf-settings-error" detail={run.detail}>{run.error}</ErrorDetail>}
      {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
      {rows.length > 0 && <p className="pf-settings-health-counts" role="status" aria-label="检查结果">
        {`${counts.fail} 项需要处理 · ${counts.warn} 项提醒 · ${counts.pass} 项正常 · ${counts.skip} 项未检查`}</p>}
      {phone && rows.length > 0 && (listed.length
        ? <ul className="pf-settings-health-list" aria-label="需要处理和提醒">
          {listed.map(row => <HealthItem key={row.id} row={row} phone onAct={act} desktopOnly={desktopOnly} />)}</ul>
        : <Empty>没有需要处理或提醒的项。</Empty>)}
      {!phone && healthSections(rows).map(section => <HealthClass key={`${run?.id}:${section.group}`} title={section.title} rows={section.rows}
        counts={section.counts} open={section.open} onAct={act} desktopOnly={desktopOnly} />)}
    </>}
  </section>;
}
