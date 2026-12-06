import { useState } from 'react';
import type { HostAihub } from '@polyforge/shared';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { formatDuration } from '../format.ts';
import { HostError, hostJson } from '../host-login.ts';
import { usePoll } from '../poll.ts';
import { usePhone } from '../mobile-shell.ts';
import { navPage } from './nav.tsx';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { hostAihubOf } from './aihub-client.ts';
import { healthCall, systemPackagesCall } from './health-client.ts';
import type { HealthRun, SystemPackagesView } from './health-client.ts';
import { healthCounts, healthGroups, healthRows, healthStatusText } from './health-rows.ts';
import type { HealthAction, HealthRow, HealthStatus } from './health-rows.ts';
import { checkHostImage } from './host-image-client.ts';
import type { HostImageCheck } from './host-image-client.ts';
import { readHostRemote } from './remote-client.ts';
import { readContainers } from './SettingsContainers.tsx';
import type { SettingsCell, SettingsPage, SettingsTarget } from './types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, ReadState, Section, StatusBadge } from './ui.tsx';
import type { BadgeTone } from './ui.tsx';
import './settings-health.css';

/*
 * 设置 › 主机 › 健康检查 (dev.31 HEALTH, owner 12-05): 「开始检查」 has the shown host run the Bundle's `pf --json doctor`
 * and ask its download origins once (GET/POST /api/host/health, workstation/service/host-health.ts); beside it the page
 * reads the states other settings pages read from their own routes (系统软件包, 主机镜像, 内置 AIHub, 容器引擎, 对外访问).
 * health-rows.ts makes one list of them: 需要处理 first, each row with its fix — a page to open, 全部重装, or a command to
 * copy. The page never checks on its own: the last check (kept by the host until it restarts) shows until the next one.
 */

type Components = {
  packages?: SystemPackagesView; image?: HostImageCheck; imageError?: string; aihub?: HostAihub;
  containers?: { state: string; enabled: boolean; message?: string }; remote?: { state: string; enabled: boolean; reason?: string };
};
const tones: Record<HealthStatus, BadgeTone | undefined> = { fail: 'red', warn: 'amber', pass: 'green', skip: undefined };

/** A route's view, or undefined when the host has no such route (404) or the read failed (that page shows why). */
async function quietly<T>(read: () => Promise<T | undefined>): Promise<T | undefined> {
  try { return await read(); } catch { return undefined; }
}

async function readComponents(signal?: AbortSignal): Promise<Components> {
  const [packages, image, aihub, containers, remote] = await Promise.all([
    quietly(() => systemPackagesCall(undefined, signal)),
    checkHostImage(signal).then(found => ({ found }), (error: unknown) => ({ error: errorText(error) })),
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
    <summary>详情</summary><pre>{text}</pre>
    <span className="desktop-error-copy">
      <button type="button" onClick={() => void copyText(text).then(() => setCopied(true), () => setCopied(false))}>复制</button>
      <span aria-live="polite">{copied === undefined ? '' : copied ? '已复制' : '无法复制，请手动选择文字。'}</span>
    </span>
  </details>;
}

function RowAction({ action, busy, onAct }: { action: HealthAction; busy: boolean; onAct: (action: HealthAction) => Promise<boolean | void> }) {
  const [said, setSaid] = useState('');
  return <span className="pf-settings-health-action">
    <Button size="small" disabled={busy} onClick={() => void onAct(action).then(done => {
      if (action.kind === 'copy') setSaid(done ? '已复制' : '无法复制');
    })}>{action.label}</Button>
    {said && <span className="pf-settings-muted" aria-live="polite">{said}</span>}
  </span>;
}

/** A row and its action; a phone offers no way to a page it does not show (polyforge#318, nav.tsx desktopOnly). */
function HealthItem({ row, busy, onAct }: { row: HealthRow; busy: boolean; onAct: (action: HealthAction) => Promise<boolean | void> }) {
  const phone = usePhone();
  return <li className="pf-settings-card pf-settings-health-row" role="group" aria-label={row.title} data-status={row.status}>
    <div className="pf-settings-health-head">
      <StatusBadge label={healthStatusText[row.status]} tone={tones[row.status]} />
      <strong>{row.title}</strong>
      {row.connection && <span className="pf-settings-muted">{row.connection}</span>}
      <span className="pf-settings-muted">{healthGroups[row.group]}</span>
      {row.action && !(phone && row.action.kind === 'open' && navPage(row.action.page)?.desktopOnly)
        && <RowAction action={row.action} busy={busy} onAct={onAct} />}
    </div>
    <p>{row.summary}</p>
    {row.detail && row.detail !== row.summary && <RowDetail text={row.detail} />}
  </li>;
}

export function SettingsHealth({ connected, cells, navigate }: {
  connected: boolean; cells?: readonly SettingsCell[]; navigate: (page: SettingsPage, target?: SettingsTarget) => void;
}) {
  const [run, setRun] = useState<HealthRun>();
  const [read, setRead] = useState<'loading' | 'done' | 'absent'>('loading');
  const [readError, setReadError] = useState('');
  const [components, setComponents] = useState<Components>({});
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const running = run?.state === 'running';
  const reinstalling = components.packages?.job?.state === 'running';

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
      else setReadError(errorText(error));
    }
  }
  usePoll(signal => connected ? load(signal) : undefined, connected && running ? 1000 : undefined, [connected, running]);
  // 全部重装 running: its row follows it.
  usePoll(async signal => {
    const packages = await quietly(() => systemPackagesCall(undefined, signal));
    if (packages && !signal.aborted) setComponents(current => ({ ...current, packages }));
  }, connected && reinstalling ? 1500 : undefined, [connected, reinstalling], false);

  async function start() {
    if (pending) return;
    setPending('run');
    setFailure(undefined);
    try {
      const [next, found] = await Promise.all([healthCall({ action: 'run' }), readComponents()]);
      setRun(next);
      setComponents(found);
    } catch (error) {
      setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally { setPending(undefined); }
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
    if (action.kind === 'copy') return copyText(action.text).then(() => true, () => false);
    if (pending) return;
    setPending('reinstall');
    setFailure(undefined);
    try {
      const packages = await systemPackagesCall({ action: 'reinstall' });
      setComponents(current => ({ ...current, packages }));
    } catch (error) {
      setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally { setPending(undefined); }
  }

  const connections = new Map((cells ?? []).map(cell => [cell.id, cell.name]));
  const rows = run ? healthRows({ doctor: run.doctor, origins: run.origins, connections, ...components }) : [];
  const counts = healthCounts(rows);
  const busy = Boolean(pending) || reinstalling;
  const list = (status: HealthStatus) => <ul className="pf-settings-health-list" aria-label={healthStatusText[status]}>
    {rows.filter(row => row.status === status).map(row => <HealthItem key={row.id} row={row} busy={busy} onAct={act} />)}
  </ul>;

  return <section className="pf-settings-health" aria-label="健康检查">
    <PageHead title="健康检查" description="检查此主机：pf doctor 的各项检查、各组件的状态和下载源。"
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
      {counts.fail > 0 && <Section title={healthStatusText.fail}>{list('fail')}</Section>}
      {counts.warn > 0 && <Section title={healthStatusText.warn}>{list('warn')}</Section>}
      {counts.pass > 0 && <Section title={healthStatusText.pass}>{list('pass')}</Section>}
      {counts.skip > 0 && <details className="pf-settings-health-skipped">
        <summary>{`${healthStatusText.skip}（${counts.skip} 项）`}</summary>{list('skip')}</details>}
    </>}
  </section>;
}
