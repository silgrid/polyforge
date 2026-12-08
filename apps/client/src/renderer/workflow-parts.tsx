import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { candidateName, candidateText } from './model-label.ts';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import type { SettingsHarnessCatalogs } from './settings/types.ts';
import type { Chain, FileDiff, Finding, Lane, LaneStep } from './workflow-client.ts';
import type { FileText, SimRun, Timeline } from './workflow-model.ts';
import { accessSummary, accessText, timeline } from './workflow-model.ts';

/** Where a step's model comes from on this host (`host_effective.from`): the host default chain, the lane's own, or none. */
export function chainSource(chain: Chain) {
  if (!chain.models.length) return 'Harness 缺省模型';
  if (chain.from === 'step_tiers.default') return '主机默认回退链';
  return `工作流自带（${chain.from || '占位'}）`;
}

/** The host's Harness catalogs, once read: they name a chain's models as 设置 does. */
export const HostCatalogs = createContext<SettingsHarnessCatalogs | undefined>(undefined);

/** 本机模型: each candidate by its model and connection, the full candidates left to the title. */
function HostChain({ chain }: { chain: Chain }) {
  const catalogs = useContext(HostCatalogs);
  if (!chain.models.length) return <>{chainSource(chain)}</>;
  return <span title={chain.models.join(' → ')}>
    {`${chain.models.map(candidate => candidateText(candidateName(candidate, catalogs))).join(' → ')}（${chainSource(chain)}）`}</span>;
}

const flags = (step: LaneStep) => [step.waivable && '可豁免', step.skippable && '可跳过', step.rewind_only && '仅回退',
  step.protected_stop && '人工确认点', step.human_mergeable && '可人工合并'].filter((flag): flag is string => Boolean(flag));

/** A step's definition and skill, and whether they fall back to the built-in `_shared` tree. */
function source(from: 'lane' | 'shared' | 'missing') {
  return from === 'shared' ? '内置 _shared' : from === 'missing' ? '缺失' : '本工作流';
}

/** Where every step's definition comes from, when it is one place for all: said once beside 「步骤」 (UI-COPY R2). */
export function sharedDefinition(steps: readonly LaneStep[]) {
  const from = steps[0]?.definition.from;
  return from && steps.every(step => step.definition.from === from) ? source(from) : undefined;
}

/** An empty cell: 「—」 on the desktop's table; a phone's step card leaves the field out (UI-COPY R3, workflow-view.css). */
const none = <span className="wf-muted" data-empty>—</span>;

/** The step table of a lane (WF design §2.3): one row per step, the original keys beside their names. */
export function StepTable({ steps }: { steps: readonly LaneStep[] }) {
  const shared = sharedDefinition(steps);
  return <div className="wf-table-wrap" role="region" aria-label="步骤表" tabIndex={0}>
    <table className="wf-steps">
      <thead><tr>
        <th scope="col">步骤</th><th scope="col">Skill</th><th scope="col">门禁 · 失败回退至</th><th scope="col">本机模型</th>
        <th scope="col">预算</th><th scope="col">标记</th><th scope="col">资源 · AIHub 授权</th>
      </tr></thead>
      <tbody>{steps.map(step => <tr key={step.id} data-step={step.id}>
        <th scope="row"><code>{step.id}</code>{!shared && <small>定义：{source(step.definition.from)}</small>}</th>
        <td data-label="Skill">{step.skill ? <><code>{step.skill.name}</code><small>{source(step.skill.from)}</small></> : none}</td>
        <td data-label="门禁">{step.gate ? <>门禁{step.on_fail ? <> · <code>{step.on_fail}</code></> : ' · 失败即结束'}</> : none}</td>
        <td data-label="本机模型"><HostChain chain={step.host_effective} /></td>
        <td data-label="预算">{step.budget.wall_minutes ? `${step.budget.wall_minutes} 分钟` : <span className="wf-muted">未设</span>}</td>
        <td data-label="标记">{flags(step).length ? flags(step).join('、') : none}</td>
        <td data-label="资源">{[step.resources.admission && `准入 ${step.resources.admission}`, step.resources.locks.length && `锁 ${step.resources.locks.join(', ')}`,
          step.hub.verbs.length && `AIHub ${step.hub.verbs.join(', ')}`, step.wrap_attrs.length && `收尾属性 ${step.wrap_attrs.join(', ')}`,
          accessSummary(step.access)]
          .filter(Boolean).join(' · ') || none}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

/** One step's keys, the inspector beside the editor's DAG (read-only: edits go through the AI's patches). */
export function StepInspector({ step, onClose }: { step: LaneStep; onClose: () => void }) {
  // A key without a value is not listed (UI-COPY R3).
  const rows = ([
    ['门禁', 'gate', step.gate ? '是' : '否'],
    ['失败回退至', 'on_fail', step.on_fail || '—'],
    ['本机模型', 'host_effective', <HostChain chain={step.host_effective} />],
    ['预算', 'budget', step.budget.wall_minutes ? `${step.budget.wall_minutes} 分钟` : '未设'],
    ['标记', 'flags', flags(step).join('、') || '—'],
    ['Skill', 'skill', step.skill ? `${step.skill.name}（${source(step.skill.from)}）` : '—'],
    ['定义', 'steps/*.md', source(step.definition.from)],
    ['资源', 'resources', [step.resources.admission, ...step.resources.locks].filter(Boolean).join(', ') || '—'],
    ['AIHub 授权', 'hub.verbs', step.hub.verbs.join(', ') || '—'],
    ['工具权限', 'access', accessText(step.access)],
  ] satisfies [string, string, ReactNode][]).filter(([, , value]) => value !== '—');
  return <section className="wf-inspector" aria-label={`步骤 ${step.id} 检查器`}>
    <header><h3><code>{step.id}</code></h3><button type="button" className="shell-button wf-link" onClick={onClose}>收起</button></header>
    <dl>{rows.map(([label, key, value]) => <div key={key}><dt>{label} <code>{key}</code></dt><dd>{value}</dd></div>)}</dl>
  </section>;
}

/** The lane's own keys as badges (acceptance, exclusive, max_rewinds, landing_lock). */
export function LaneBadges({ lane }: { lane: Lane }) {
  return <p className="wf-badges">
    <small className="wf-badge">验收 {lane.acceptance === 'required' ? '必需' : '不需'}</small>
    {lane.exclusive && <small className="wf-badge" data-tone="amber">每项目仅一个未完成工单</small>}
    <small className="wf-badge">自动回退最多 {lane.max_rewinds} 次</small>
    {lane.landing_lock && <small className="wf-badge">落地锁 {lane.landing_lock.enter}..{lane.landing_lock.exit}</small>}
  </p>;
}

/** The checks' findings — pf's loader defects (WFC-*), check's lint (WFL-*), the host's own (WFS-*) — errors first. */
export function Findings({ items, label = '校验结果' }: { items: readonly Finding[]; label?: string }) {
  const order = { error: 0, warning: 1, info: 2 };
  const rows = [...items].sort((a, b) => order[a.severity] - order[b.severity]);
  if (!rows.length) return <p className="wf-ok" role="status">校验通过，没有问题。</p>;
  const tone = { error: '错误', warning: '警告', info: '提示' };
  return <ul className="wf-findings" aria-label={label}>
    {rows.map((row, index) => <li key={index} data-severity={row.severity}>
      <span className="wf-badge" data-tone={row.severity === 'error' ? 'red' : row.severity === 'warning' ? 'amber' : undefined}>{tone[row.severity]}</span>
      <code>{row.code}</code><span>{row.message}</span>
      <small>{[row.file.split('/').at(-1), row.line && `第 ${row.line} 行`, row.path].filter(Boolean).join(' · ')}</small>
    </li>)}
  </ul>;
}

/** The host's file diffs (unified hunks, 3 lines of context), one fold per file, open when there are few. */
export function DiffView({ files, empty = '没有改动。', label = '文件改动' }: { files: readonly FileDiff[]; empty?: string; label?: string }) {
  if (!files.length) return <p className="wf-muted" role="status">{empty}</p>;
  return <div className="wf-diff" role="region" aria-label={label}>
    {files.map(file => <details key={file.path} open={files.length <= 4} data-status={file.status}>
      <summary><code>{file.path}</code><small>{file.status === 'added' ? '新增' : file.status === 'removed' ? '删除' : '修改'}
        {` +${file.added} −${file.removed}`}</small></summary>
      <pre aria-label={`${file.path} 的改动`}>{file.patch.replace(/\n$/, '').split('\n').map((line, row) => <span key={row}
        data-kind={line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}>{line}{'\n'}</span>)}</pre>
    </details>)}
  </div>;
}

// A run that ends blocked parks its work item: the page calls it 搁置, as the work item's status.
const finalLabels: Record<string, string> = {
  completed: '完成', failed_gate: '门禁失败结束', cancelled: '取消', blocked: '搁置', awaiting_owner: '等待负责人', limit: '超出上限', '': '未运行',
};
export const finalLabel = (final: string) => finalLabels[final] ?? final;
const statusLabels: Record<string, string> = { done: '完成', fail: '未通过', blocked: '阻塞', waive: '豁免', rewind: '负责人回退', cancel: '取消' };

/** A scenario's name as the page says it (自动场景 by their kind). */
export function scenarioLabel(run: SimRun) {
  if (!run.auto) return run.name;
  const [, , target] = run.name.split(':');
  const kinds: Record<string, string> = { 'all-green': '全部通过', 'gate-fail': `门禁 ${target} 失败一次`, 'rewinds-exhausted': `门禁 ${target} 回退耗尽`,
    skip: `跳过 ${target}`, human: `${target} 由人完成` };
  return `自动：${kinds[run.auto] ?? run.name}`;
}

/** The swimlane timeline of a simulated run: a row per step, a column per dispatch, then the events as a list. */
export function TimelineView({ run, order }: { run: SimRun; order: readonly string[] }) {
  const view: Timeline = timeline(run, order);
  return <section className="wf-timeline" aria-label={`模拟时间线 ${scenarioLabel(run)}`}>
    <p className="wf-timeline-summary">结果：<strong>{finalLabel(run.final)}</strong> · {view.columns.filter(column => column.round).length} 次派发
      · 回退 {run.rewinds} 次 · 人工点 {run.asks} 个{run.ok ? '' : ' · 与预期不符'}</p>
    {run.error && <p className="wf-error" role="alert">{run.error}</p>}
    {run.mismatches.length > 0 && <ul className="wf-findings" aria-label="与预期不符">{run.mismatches.map(item => <li key={item} data-severity="error"><span>{item}</span></li>)}</ul>}
    <div className="wf-lanes" role="img" aria-label="泳道时间线" style={{ gridTemplateColumns: `max-content repeat(${Math.max(1, view.columns.length)}, minmax(34px, max-content))` }}>
      {view.lanes.map((lane, row) => <div key={lane} className="wf-lane" style={{ gridRow: row + 1 }}>
        <code className="wf-lane-name" style={{ gridColumn: 1, gridRow: row + 1 }}>{lane}</code>
        {view.columns.map((column, index) => column.step === lane && <span key={column.seq} className="wf-lane-cell"
          style={{ gridColumn: index + 2, gridRow: row + 1 }} data-status={column.status ?? (column.round ? 'open' : 'skipped')}
          data-resume={column.resume || undefined} title={[column.round && `第 ${column.round} 轮${column.resume ? '（续接）' : ''}`, column.summary].filter(Boolean).join(' · ')}>
          {column.round ?? '跳'}
          {column.marks.some(mark => mark.kind === 'ask' || mark.kind === 'protected_stop') && <i data-mark="ask">问</i>}
          {column.marks.some(mark => mark.kind === 'rewind') && <i data-mark="rewind">退</i>}
          {column.marks.some(mark => mark.kind === 'stop') && <i data-mark="stop">停</i>}
        </span>)}
      </div>)}
    </div>
    <ol className="wf-events" aria-label="模拟事件">
      {run.timeline.map(event => <li key={event.seq} data-kind={event.kind}>
        <small>{event.seq}</small>{eventText(event)}
      </li>)}
    </ol>
  </section>;
}

function eventText(event: SimRun['timeline'][number]): ReactNode {
  const step = event.step ? <code>{event.step}</code> : null;
  switch (event.kind) {
    case 'step_start': return <>{step} 第 {event.round} 轮开始{event.resume ? '（续接）' : ''}</>;
    case 'handoff': return <>{step} 交接：{statusLabels[event.status ?? ''] ?? event.status}{event.summary ? ` · ${event.summary}` : ''}</>;
    case 'rewind': return event.class === 'landing' ? <>落地锁重入：回到 <code>{event.target}</code>{event.reason ? `（${event.reason}）` : ''}</>
      : <>{step} 回退至 <code>{event.target}</code>（{event.class === 'owner' ? '负责人回退' : event.class === 'uncounted' ? '不计次'
        : `第 ${event.count}/${event.max} 次`}）</>;
    case 'ask': return <>{step} 询问{event.who === 'person' ? '执行人' : '负责人'}：{event.why}{event.answer ? ` → ${event.answer}` : '（等待答复）'}</>;
    case 'protected_stop': return <>{step} 人工确认点：{event.why}{event.answer ? ` → ${event.answer}` : '（等待确认）'}</>;
    case 'landing_lock': return <>{step} {event.action === 'enter' ? '进入' : '离开'}落地锁</>;
    case 'skipped': return <>{step} 跳过（{event.reason === 'rewind_only' ? '仅回退步骤' : '项目设置跳过'}）</>;
    case 'wrap': return <>工单结束：{finalLabel(event.status ?? '')}</>;
    case 'stop': return <>停止：{finalLabel(event.status ?? '')}{event.reason ? ` · ${event.reason}` : ''}</>;
  }
}

type Doc = { key: string; title: string; text: string | null; note?: string };

/**
 * README rendered, then each step's definition and skill (which may come from the built-in `_shared` tree) and the
 * lane's other files, each folded; markdown renders, other files show as text.
 */
export function LaneDocs({ texts, definitions = {}, skills = {} }: {
  texts: readonly FileText[];
  definitions?: Record<string, { from: 'lane' | 'shared' | 'missing'; text: string | null }>;
  skills?: Record<string, { name: string; from: 'lane' | 'shared' | 'missing'; text: string | null }>;
}) {
  const readme = texts.find(file => file.path === 'README.md');
  const shown = new Set(['README.md']);
  const docs: Doc[] = [];
  for (const [step, definition] of Object.entries(definitions)) {
    const path = `steps/${step}.md`;
    if (definition.from === 'lane') shown.add(path);
    docs.push({ key: `definition:${step}`, title: path, text: definition.text, note: source(definition.from) });
  }
  for (const [step, skill] of Object.entries(skills)) {
    const path = `skills/${skill.name}.md`;
    if (skill.from === 'lane') shown.add(path);
    docs.push({ key: `skill:${step}`, title: `${path}（${step}）`, text: skill.text, note: source(skill.from) });
  }
  for (const file of [...texts].sort((a, b) => a.path.localeCompare(b.path))) {
    if (!shown.has(file.path)) docs.push({ key: `file:${file.path}`, title: file.path, text: file.text });
  }
  const [open, setOpen] = useState<string>();
  return <section className="wf-docs" aria-label="文档">
    {readme ? <div className="wf-readme"><SafeSessionMarkdown text={readme.text} /></div> : <p className="wf-muted">没有 README.md。</p>}
    {docs.length > 0 && <ul className="wf-files" aria-label="步骤定义与文件">{docs.map(doc => <li key={doc.key}>
      <details open={open === doc.key} onToggle={event => {
        const opened = event.currentTarget.open;
        setOpen(current => opened ? doc.key : current === doc.key ? undefined : current);
      }}>
        <summary><code>{doc.title}</code>{doc.note && <small>{doc.note}</small>}</summary>
        {open === doc.key && (doc.text === null ? <p className="wf-muted">读不到内容。</p>
          : doc.title.endsWith('.md') || doc.key.startsWith('skill:') ? <div className="wf-readme"><SafeSessionMarkdown text={doc.text} /></div>
          : <pre className="wf-file-text">{doc.text}</pre>)}
      </details>
    </li>)}</ul>}
  </section>;
}
