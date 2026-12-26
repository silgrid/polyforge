import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { copyText } from '@polyforge/ui/kit/browser';
import { formatDuration } from '@polyforge/ui/kit/browser';
import { connectionLost, HostError } from '@polyforge/ui/kit/browser';
import { usePhone } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { ErrorDetail } from '@polyforge/ui/kit/components';
import { healthCall } from './health-client.ts';
import type { HealthRun } from './health-client.ts';
import { healthCounts, healthRows, healthStatusText, needsCare, phoneRows, worstFirst } from './health-view.ts';
import type { HealthAction, HealthPart, HealthRow, HealthStatus, LinuxSandboxHealth } from './health-view.ts';
import type { SettingsCell, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import { Button, Empty, failureDetail, FoldRow, Icon, ObjectPage, ReadState, ScrollList, SettingBlock, SettingsCard, StatusBadge, useFold } from '@polyforge/ui/kit/components';
import type { BadgeTone } from '@polyforge/ui/kit/components';
import './settings-health.css';
import { useReadAgain } from '@polyforge/ui/kit/browser';

/*
 * 设置 › 主机 › 健康检查: 「开始检查」 has the shown host run `pf doctor --page`, read its services, Tailscale, download
 * origins, disks and umask (GET/POST /api/host/health, packages/host/src/host-health.ts), and in the Linux app its own
 * computer's AppArmor state (the readLinuxSandbox prop, polyforgeClient.linuxSandbox). health-view.ts makes the rows; the
 * page lists them in one card as they arrive, what needs care first with its sentence and its fix — a page to open or a
 * command to copy — and the rest folded in one line, 「正常 26 项」; a row's name opens its details, doctor's words under
 * 「原文」, a row of tools one part each with its own fix. A phone has cards of 需要处理 and 提醒 with the pages to go to (a
 * fix that opens a page the phone does not show is left out, by the desktopOnly prop) and, in that line, names and
 * sentences alone. The page never checks on its own: the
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

/** A phone offers no way to a page it does not show (nav.tsx desktopOnly). */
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

/** A phone's row: a card with its sentence, its parts and its fix. */
function HealthItem({ row, onAct, desktopOnly }: { row: HealthRow; onAct: Act; desktopOnly: DesktopOnly }) {
  return <li className="pf-set-card pf-settings-health-row" role="group" aria-label={row.title} data-status={row.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[row.status]} tone={tones[row.status]} />
      <strong>{row.title}</strong>
      {row.connection && <span className="pf-settings-muted">{row.connection}</span>}
      {offered(row.action, true, desktopOnly) && <RowAction action={row.action} onAct={onAct} />}
    </div>
    <p>{row.summary}</p>
    <Parts row={row} phone onAct={onAct} desktopOnly={desktopOnly} />
  </li>;
}

function Parts({ row, ...item }: { row: HealthRow; phone: boolean; onAct: Act; desktopOnly: DesktopOnly }) {
  return row.parts && row.parts.length > 0 && <ul className="pf-settings-health-parts" aria-label={`${row.title}：逐项`}>
    {row.parts.map(part => <PartItem key={part.id} part={part} {...item} />)}
  </ul>;
}

const RowName = ({ row }: { row: HealthRow }) => <>{row.title}{row.connection && <span className="pf-settings-muted"> {row.connection}</span>}</>;

/** The rows that are well or were not checked, in one line that opens them under it. */
function WellRows({ rows, children }: { rows: readonly HealthRow[]; children: ReactNode }) {
  const { pass, skip } = healthCounts(rows);
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen(!open);
  return rows.length > 0 && <FoldRow still open={open} onToggle={toggle}
    control={<span className="pf-settings-muted pf-settings-health-toggle" aria-hidden onClick={toggle}>{open ? '收起' : '展开'}</span>}
    name={[pass && `正常 ${pass} 项`, skip && `未检查 ${skip} 项`].filter(Boolean).join(' · ')}>{children}</FoldRow>;
}

/** A desktop's list: a row that needs care says its sentence and fix; a row's name opens its parts and doctor's words. */
function HealthList({ care, well, onAct, desktopOnly }: { care: HealthRow[]; well: HealthRow[]; onAct: Act; desktopOnly: DesktopOnly }) {
  const fold = useFold();
  const item = (row: HealthRow) => {
    const wrong = needsCare(row);
    const more = row.detail !== undefined && row.detail !== row.summary;
    return <FoldRow key={row.id} {...fold(row.id)} role="group" aria-label={row.title} data-status={row.status} note={wrong && row.summary} name={<RowName row={row} />}
      control={<>{wrong ? <StatusBadge label={healthStatusText[row.status]} tone={tones[row.status]} /> : <span className="pf-set-value">{healthStatusText[row.status]}</span>}
        {row.action && <RowAction action={row.action} onAct={onAct} />}</>}>
      {(!wrong || more || Boolean(row.parts?.length)) && <SettingBlock>
        {!wrong && <p>{row.summary}</p>}
        <Parts row={row} phone={false} onAct={onAct} desktopOnly={desktopOnly} />
        {more && <RowDetail text={row.detail!} />}
      </SettingBlock>}
    </FoldRow>;
  };
  return <SettingsCard><ScrollList tall>{care.map(item)}<WellRows rows={well}>{well.map(item)}</WellRows></ScrollList></SettingsCard>;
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
  const care = phone ? phoneRows(rows) : worstFirst(rows.filter(needsCare));
  const well = worstFirst(rows.filter(row => !needsCare(row)));
  const badge = care.length ? { label: `${care.length} 项要处理`, tone: 'amber' as const } : run?.state === 'done' ? { label: '正常', tone: 'green' as const } : undefined;
  return <ObjectPage title="健康检查" description="检查此主机的服务、工具、磁盘和下载源。"
    badge={!phone && rows.length > 0 && !running ? badge : undefined}
    actions={connected && read === 'done' ? running
        ? <Button size="small" disabled={pending === 'cancel'} onClick={() => void cancel()}>取消</Button>
        : <Button size="small" kind="primary" icon={<Icon name="check" />} disabled={Boolean(pending)} aria-busy={pending === 'run' || undefined}
          onClick={() => void start()}>{run && !phone ? '重新检查' : '开始检查'}</Button> : undefined}>
    <section className="pf-settings-health" aria-label="健康检查">
    {!connected && <Empty>未连接主机</Empty>}
    {connected && read === 'loading' && <ReadState loading={!readError} error={readError} what="健康检查" onRetry={() => void load()} />}
    {connected && read === 'absent' && <p className="pf-settings-env-issue" role="note">此主机的版本还没有健康检查，请先更新主机。</p>}
    {connected && read === 'done' && <>
      {readError && <p className="pf-settings-error" role="status">无法读取检查结果，正在重试。</p>}
      {!run && <Empty>还没有检查过。点「开始检查」检查此主机。</Empty>}
      {running && <p role="status">正在检查…（{formatDuration(run.elapsedMs)}）· 已查 {rows.length} 项</p>}
      {run && !running && <p className="pf-settings-muted" role="status">
        {`上次检查：${new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}，用时 ${formatDuration(run.elapsedMs)}`}
        {run.state === 'cancelled' ? `，已取消，已查 ${rows.length} 项。` : '。'}</p>}
      {run?.state === 'failed' && run.error && <ErrorDetail className="pf-settings-error" detail={run.detail}>{run.error}</ErrorDetail>}
      {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
      {phone && rows.length > 0 && <p className="pf-settings-health-counts" role="status" aria-label="检查结果">
        {`${counts.fail} 项需要处理 · ${counts.warn} 项提醒 · ${counts.pass} 项正常 · ${counts.skip} 项未检查`}</p>}
      {phone && care.length > 0 && <ul className="pf-settings-health-list" aria-label="需要处理和提醒">
        {care.map(row => <HealthItem key={row.id} row={row} onAct={act} desktopOnly={desktopOnly} />)}</ul>}
      {phone && run?.state === 'done' && !care.length && <Empty>没有需要处理或提醒的项。</Empty>}
      {phone && well.length > 0 && <SettingsCard><WellRows rows={well}>{well.map(row =>
        <FoldRow key={row.id} name={<RowName row={row} />} note={row.summary} />)}</WellRows></SettingsCard>}
      {!phone && rows.length > 0 && <HealthList care={care} well={well} onAct={act} desktopOnly={desktopOnly} />}
    </>}
  </section></ObjectPage>;
}
