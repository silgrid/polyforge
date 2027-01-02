import { useEffect, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { LANE_AGENT_FILE, type LaneFiles, type LaneTrial, type ShareOrigin } from '@polyforge/contract';
import { Button, ErrorDetail, Field, SafeSessionMarkdown } from '../kit/components/index.ts';
import { replaceBody, type WorkflowCopyState } from './copy-state.ts';
import { LaneGraph } from './graph.tsx';
import { isTicketLane, laneBodyText } from './model.ts';
import { TrialResult } from './trial.tsx';

export function WorkflowCopyBanner({ state, busy }: { state: WorkflowCopyState; busy: boolean }) {
  return <>
    {state.conflict && <div className="wf-copy-conflict" role="alert">
      <p className="wf-error">冲突：{state.conflict}</p>
      <div className="agents-actions">
        <Button size="small" disabled={state.resolving} onClick={() => void state.reloadLatest()}>载入最新</Button>
        {state.editing.unsaved && (
          <Button size="small" kind="primary" disabled={busy || state.resolving} onClick={() => void state.overwriteConflict()}>
            覆盖
          </Button>
        )}
      </div>
    </div>}
    {state.error && <p className="wf-error" role="alert">{state.error}</p>}
  </>;
}

export function WorkflowCopyContent({ state, origin, locked, onAskTrial, renderOwn }: {
  state: WorkflowCopyState;
  origin?: ShareOrigin;
  locked: boolean;
  onAskTrial?: (trial: LaneTrial) => void;
  renderOwn?: (files: LaneFiles, edit: (path: string, content: string) => void, locked: boolean, ticket: boolean) => ReactNode;
}) {
  const { copy, files, loading, loadError, invalidHeader, header, steps, noSteps, trial, edit, editHeader, reloadLatest } = state;
  const [active, setActive] = useState('LANE.md');
  useEffect(() => {
    setActive(previous => (previous in files ? previous : 'LANE.md'));
  }, [copy?.id, files]);

  if (loading && !copy) return <p className="wf-muted" role="status">正在读取工作流副本…</p>;
  if (loadError && !copy) {
    return <div role="alert" className="wf-detail-error">
      <ErrorDetail>{loadError}</ErrorDetail>
      <Button size="small" onClick={() => void reloadLatest()}>重试读取</Button>
    </div>;
  }
  if (!copy) return null;

  const laneMd = files['LANE.md'] ?? '';
  const ticket = header ? isTicketLane(header) : false;
  const paths = Object.keys(files)
    .filter(path => path !== LANE_AGENT_FILE)
    .sort((a, b) => (a === 'LANE.md' ? -1 : b === 'LANE.md' ? 1 : a.localeCompare(b)));
  const markdown = active.endsWith('.md');
  const fixedName = Boolean(copy.builtin || origin);
  const nameHint = copy.builtin
    ? '内置工作流不能改名；如需更名请点击「复制一份」。'
    : origin ? '从 AIHub 安装的工作流不能改名；如需更名请点击「复制一份」。' : undefined;
  const onFileInput = (path: string) => (event: ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) =>
    edit(path, event.target.value);

  return <section className="wf-copy-editor" aria-label="副本编辑">
    {invalidHeader && <div className="wf-copy-errors" role="alert">
      <p className="wf-error">LANE.md 头部解析失败，已切换到 Markdown 原文编辑：</p>
      <ul>{copy.errors.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </div>}

    {!invalidHeader && <>
      <section className="wf-copy-head-form" aria-label="工作流头部">
        <Field label="名称" hint={nameHint}>
          <input aria-label="工作流名称" disabled={locked || fixedName} value={header?.lane ?? ''}
            onChange={event => editHeader('lane', event.target.value)} />
        </Field>
        <Field label="说明">
          <input aria-label="工作流说明" disabled={locked} value={header?.summary ?? ''}
            onChange={event => editHeader('summary', event.target.value)} />
        </Field>
      </section>
      <TrialResult run={trial.run} onPath={trial.choose} onAsk={onAskTrial} />
      <section className="wf-copy-graph" aria-label="步骤图编辑">
        <h2>步骤图</h2>
        {noSteps
          ? <p className="wf-empty">暂无步骤，在左侧告诉 AI 你想要什么流程</p>
          : <LaneGraph steps={steps} pipelines={header?.pipelines} trial={trial.row} backLabel={ticket ? '返工' : '退回'} />}
      </section>
    </>}

    <nav className="wf-copy-files" aria-label="副本文件">
      {paths.map(path => <button key={path} type="button" className="wf-copy-file"
        aria-pressed={active === path} onClick={() => setActive(path)}>
        {path === 'LANE.md' ? '正文 · LANE.md' : path}
      </button>)}
    </nav>

    {active === 'LANE.md' ? <section className="wf-copy-pane" aria-label="LANE.md 编辑">
      {invalidHeader ? <>
        <h2>LANE.md 原文</h2>
        <Field label="LANE.md 原文" error={copy.errors.join('；') || '头部解析失败'}>
          <textarea aria-label="LANE.md 原文" rows={16} disabled={locked} value={laneMd} onChange={onFileInput('LANE.md')} />
        </Field>
      </> : <>
        <h2>正文 Markdown</h2>
        <Field label="正文 Markdown">
          <textarea aria-label="工作流正文 Markdown" rows={12} disabled={locked} value={laneBodyText(laneMd)}
            onChange={event => edit('LANE.md', replaceBody(laneMd, event.target.value))} />
        </Field>
        <h2>正文预览</h2>
        <div className="wf-markdown"><SafeSessionMarkdown text={laneBodyText(laneMd)} /></div>
      </>}
    </section> : <section className="wf-copy-pane" aria-label={`${active} 编辑`}>
      <h2>{active}</h2>
      <Field label={`${active} 内容${markdown ? '（Markdown）' : ''}`}>
        <textarea aria-label={`${active} 内容`} rows={14} disabled={locked} value={files[active] ?? ''} onChange={onFileInput(active)} />
      </Field>
      {markdown && <>
        <h2>预览</h2>
        <div className="wf-markdown"><SafeSessionMarkdown text={files[active] ?? ''} /></div>
      </>}
    </section>}

    {renderOwn?.(files, edit, locked, ticket)}
  </section>;
}
