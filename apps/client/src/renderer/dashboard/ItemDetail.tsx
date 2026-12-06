// A work item's read-only detail (design v1 §5.3, v2 §5): its AIHub row, its current step on any machine (dev.31: its
// host's live summary — step, harness and model, another machine's waiting question), and its steps — this host's own job read every
// 30 s, another machine's read once when the owner asks (the AIHub relays it, with a quota). The only ways out are
// jumps: 「去答复 ›」, 「在「工单」中打开 ›」, 「去设置 › 工作空间」.
import { useEffect, useRef, useState } from 'react';
import type { JobDetail } from '../../shared/contract.ts';
import type { DashboardItem, DashboardProject, Row } from '@polyforge/shared';
import { jobDetail, listFailure, workflowSteps } from '../../shared/jobs-wire.ts';
import { dateMinute } from '../format.ts';
import { statusLabel, stepLabel } from '../WorkStepPreview.tsx';
import { Button } from '../ui/index.ts';
import { BackIcon } from '../ui/icons.tsx';
import { itemNumber, itemTitle, machineLabel, modelText, sinceText, stepText, timeText, unreportedText } from './model.ts';
import { Loading, ReadError, SettingsJump, Tag } from './parts.tsx';
import { DashboardReadError, dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

/** What a progress read found: the steps, or the host's note why there are none here. */
type Progress = { note: string } | (JobDetail & { steps: JobDetail['steps'] });

/** GET /api/dashboard/progress (the shape of /api/polyforge/watch), checked against the work item it asked for. */
async function readProgress(path: string, signal: AbortSignal): Promise<Progress> {
  const data = await readDashboard(path, signal);
  const asked = new URL(path, 'http://dashboard.invalid').searchParams;
  if (data.status === null) {
    if (typeof data.error === 'string' && data.error.trim()) {
      const failure = listFailure(data);
      throw new DashboardReadError(data.error.slice(0, 2000), undefined, failure ? [failure.reason, failure.detail].filter(Boolean).join('\n') : undefined);
    }
    return { note: typeof data.note === 'string' && data.note.trim() ? data.note.slice(0, 2000) : '暂无执行步骤' };
  }
  const detail = jobDetail(data, asked.get('wi') ?? '', asked.get('profile') ?? '');
  if (!detail) throw new DashboardReadError('主机返回的执行状态与所选工单不符。');
  return { ...detail, steps: workflowSteps(detail) };
}

/** GET /api/dashboard/item, checked against the row it was opened from. */
async function readItem(path: string, signal: AbortSignal): Promise<DashboardItem> {
  const data = await readDashboard(path, signal) as Partial<DashboardItem>;
  const asked = new URL(path, 'http://dashboard.invalid').searchParams;
  if (!data.item || data.item.id !== asked.get('wi')) throw new DashboardReadError('主机返回的详情与所选工单不符。');
  return data as DashboardItem;
}

function Steps({ progress }: { progress: Progress }) {
  if ('note' in progress) return <p className="dash-empty">{progress.note}</p>;
  if (!progress.steps.length) return <p className="dash-empty">暂无执行步骤</p>;
  return <>
    <ol className="dash-steps">{progress.steps.map((step, index) => <li key={step.name}
      aria-current={step.name === progress.currentStep ? 'step' : undefined}>
      <span className="dash-step-index">{index + 1}</span><span className="dash-step-name">{stepLabel(step.name)}</span>
      <Tag tone={step.status === 'running' ? 'blue' : step.status === 'done' || step.status === 'completed' ? 'green'
        : step.status === 'needs_input' ? 'amber' : 'neutral'}>{statusLabel(step.status)}</Tag>
    </li>)}</ol>
    {progress.question && <p className="dash-question"><strong>等待答复：</strong>{progress.question.question}</p>}
  </>;
}

const at = (value: string | undefined) => (value && dateMinute(value)) || '—';

export function ItemDetail({ phone = false, profile, row, now, project, onBack, onAnswer, onOpenWorkItem }: {
  /** A phone: 「← #317 标题」 is the detail's one title row, the page's head hidden (polyforge#318 H-B4). */
  phone?: boolean;
  profile: string; row: Row; now: number; project?: DashboardProject;
  onBack: () => void; onAnswer: (wi: string) => void; onOpenWorkItem?: (wi: string) => void;
}) {
  const read = usePolledRead(dashboardPaths.item(profile, row.id), readItem);
  const item = read.value?.item;
  const shown: Row & { content?: string } = item ?? row;
  const local = Boolean(shown.local);
  const relayed = !local && Boolean(shown.machine) && (shown.status === 'running' || shown.status === 'blocked');
  const progress = usePolledRead(local ? dashboardPaths.progress(profile, row.id) : undefined, readProgress, refreshMs.progress);
  // Another machine's steps: one read per press, never again by itself (the relay's quota is shared with `pf watch`).
  const [once, setOnce] = useState<{ at: number; value?: Progress; error?: DashboardReadError; reading?: true }>();
  const abort = useRef<AbortController>(undefined);
  useEffect(() => () => abort.current?.abort(), []);
  async function readOnce() {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setOnce({ at: Date.now(), reading: true });
    try {
      const value = await readProgress(dashboardPaths.progress(profile, row.id), controller.signal);
      if (!controller.signal.aborted) setOnce({ at: Date.now(), value });
    } catch (error) {
      if (!controller.signal.aborted) setOnce({ at: Date.now(), error: error instanceof DashboardReadError ? error : new DashboardReadError('无法读取进度。') });
    }
  }
  const bound = Boolean(project?.bound.length);
  // A field without a value is left out (UI-COPY R3: no 「—」 row).
  const fields = ([
    ['项目', shown.project], ['工作流', shown.bundle ?? '—'], ['优先级', shown.priority ?? '—'], ['提单人', shown.reporter ?? '—'],
    ['认领者', shown.assignee ?? '—'], ['创建', at(shown.createdAt)], ['更新', at(shown.updatedAt)], ['认领机器', machineLabel(shown) ?? '—'],
    ['开始', at(shown.startedAt)], ['已运行', sinceText(shown.startedAt, now) ?? '—'],
    ['当前步骤', (shown.live && stepText(shown.live, stepLabel)) ?? unreportedText(shown) ?? '—'],
    ['harness · 模型', modelText(shown.live) ?? '—'],
    ['等待依赖', shown.waitingFor?.length ? shown.waitingFor.map(wait => `${wait.slug}（${statusLabel(wait.status)}）`).join('、') : '—'],
    ['落地锁排位', shown.landingLock?.positions.length ? shown.landingLock.positions.map(lock => `${lock.repo} ${lock.branch} 第 ${lock.position} 位`).join('；') : '—'],
    ['子工单', shown.childCount ? `${shown.childCount} 张` : '—'],
  ] satisfies [string, string][]).filter(([, value]) => value !== '—');
  return <section className="dash-detail dash-card" aria-label="工单详情">
    {!phone && <button type="button" className="dash-link dash-detail-back" data-back-action onClick={onBack}>返回列表</button>}
    <header className="dash-detail-head">
      {phone && <button type="button" className="shell-button shell-icon-button dash-detail-back" data-back-action aria-label="返回列表"
        title="返回列表" onClick={onBack}><BackIcon /></button>}
      <h3>{itemNumber(shown)} {itemTitle(shown)}</h3>
      <Tag tone={shown.status === 'running' ? 'blue' : shown.status === 'blocked' ? 'red' : 'neutral'}>{statusLabel(shown.status)}</Tag>
    </header>
    {read.error && <ReadError error={read.error} retry={read.refresh} what="无法读取工单详情" />}
    {!item && !read.error && <Loading what="工单详情" />}
    <dl className="dash-fields">{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {/* another machine's waiting question; this host's own job shows its question with its steps, below */}
    {!local && shown.live?.question !== undefined && <p className="dash-question"><strong>等待答复：</strong>{shown.live.question}</p>}
    {shown.content?.trim() && <><h4>正文</h4><p className="dash-prose">{shown.content}</p></>}
    <h4>步骤</h4>
    {local ? progress.value ? <Steps progress={progress.value} /> : progress.error
      ? <ReadError error={progress.error} retry={progress.refresh} what="无法读取执行步骤" /> : <Loading what="执行步骤" />
      : relayed ? <div className="dash-relay">
        <p>在 {shown.machine} 上运行。步骤只记在那台机器上，点一下读一次（经中继，有配额）。</p>
        <Button size="small" disabled={once?.reading} onClick={() => void readOnce()}>读取一次进度</Button>
        {once?.value && <><Steps progress={once.value} /><small>读取于 {timeText(once.at)} · 只读这一次，不会自动刷新</small></>}
        {once?.error && <ReadError error={once.error} />}
      </div> : <p className="dash-empty">{shown.status === 'queued' ? '还没有机器认领，没有步骤可读。' : '此工单当前不在执行，没有可读的步骤。'}</p>}
    <div className="dash-detail-jumps">
      {shown.local?.awaiting && <button type="button" className="dash-link" onClick={() => onAnswer(shown.id)}>去答复 ›</button>}
      {bound && onOpenWorkItem && <button type="button" className="dash-link" onClick={() => onOpenWorkItem(shown.id)}>在「工单」中打开 ›</button>}
      {project && !bound && project.status === 'active' && <span className="dash-bind"><span className="dash-warn">本机未绑定此项目</span>
        <SettingsJump jump={{ to: 'workspaces' }} /></span>}
    </div>
  </section>;
}
