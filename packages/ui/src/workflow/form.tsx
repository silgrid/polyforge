import { useState } from 'react';
import type { LaneFiles, LaneHeader, LaneStep } from '@polyforge/contract';
import { formatLane, parseHeader, splitLane } from '@polyforge/workflow/model';
import { LaneGraph } from './graph.tsx';

export type Draft = { header: LaneHeader; files: LaneFiles; body: string };

function Advanced({ draft, update }: { draft: Draft; update: (draft: Draft) => void }) {
  const [yaml, setYaml] = useState<string>();
  const [error, setError] = useState('');
  const original = splitLane(formatLane(draft.header, '')).yaml;
  return <details>
    <summary>完整 YAML 头（参数、权限与交接要求）</summary>
    <textarea aria-label="完整 YAML 头" rows={15} value={yaml ?? original}
      onChange={event => setYaml(event.target.value)}/>
    <button onClick={() => {
      try {
        const header = parseHeader(`---\n${yaml ?? original}\n---\n`, draft.header.lane);
        update({ ...draft, header });
        setError('');
        setYaml(undefined);
      } catch (e) { setError(String(e)); }
    }}>应用 YAML</button>
    {yaml !== undefined && <span>尚未应用，保存仅使用表单中的值。</span>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function LaneForm({ draft, update }: { draft: Draft; update: (draft: Draft) => void }) {
  const { header, files, body } = draft;
  const steps = header.steps;
  const change = (patch: Partial<LaneHeader>) => update({ ...draft, header: { ...header, ...patch } });
  const edit = (index: number, patch: Partial<LaneStep>) => {
    const next = steps.slice();
    next[index] = { ...steps[index], ...patch };
    change({ steps: next });
  };
  function move(index: number, offset: number) {
    const next = steps.slice();
    next.splice(index + offset, 0, ...next.splice(index, 1));
    change({ steps: next });
  }
  const briefs = [...new Set(steps.flatMap(s => s.brief ? [s.brief] : []))];
  return <>
    <LaneGraph steps={steps}/>
    <label>摘要<input value={header.summary} onChange={e => change({ summary: e.target.value })}/></label>
    <label>返工上限<input type="number" min={0} placeholder="2" value={header.max_rework ?? ''}
      onChange={e => change({ max_rework: e.target.value === '' ? undefined : Number(e.target.value) })}/></label>
    <label><input type="checkbox" checked={header.exclusive ?? false}
      onChange={e => change({ exclusive: e.target.checked })}/>同项目独占</label>
    <label>验收<select value={header.acceptance ?? 'required'}
      onChange={e => change({ acceptance: e.target.value as LaneHeader['acceptance'] })}>
      <option value="required">需要</option><option value="none">无需</option>
    </select></label>
    {steps.map((step, i) => <fieldset key={i}>
      <legend>步骤 {i + 1}</legend>
      <label>编号<input aria-label={`步骤 ${i + 1} 编号`} value={step.id} onChange={e => edit(i, { id: e.target.value })}/></label>
      <label>执行<select value={step.run} onChange={e => edit(i, { run: e.target.value as LaneStep['run'] })}>
        {['session', 'tool:sync', 'tool:publish', 'tool:merge'].map(run => <option key={run}>{run}</option>)}
      </select></label>
      <label>说明路径<input value={step.brief ?? ''} placeholder={step.run === 'tool:sync' ? '可选冲突说明' : ''}
        onChange={e => edit(i, { brief: e.target.value || undefined })}/></label>
      <label>时限<input value={step.budget ?? ''} placeholder="如 30m"
        onChange={e => edit(i, { budget: e.target.value || undefined })}/></label>
      <label>返工目标<input placeholder="用逗号分隔" value={step.back?.join(',') ?? ''}
        onChange={e => edit(i, { back: e.target.value ? e.target.value.split(',').map(v => v.trim()) : undefined })}/></label>
      <button disabled={!i} onClick={() => move(i, -1)}>上移</button>
      <button disabled={i === steps.length - 1} onClick={() => move(i, 1)}>下移</button>
      <button onClick={() => change({ steps: steps.filter((_, n) => n !== i) })}>移除</button>
    </fieldset>)}
    <button onClick={() => change({ steps: [...steps, { id: '', run: 'session' }] })}>添加步骤</button>
    <Advanced draft={draft} update={update}/>
    <label>正文 Markdown<textarea rows={20} value={body} onChange={e => update({ ...draft, body: e.target.value })}/></label>
    {briefs.map(path => <details key={path} open={files[path] === undefined || files[path] === ''}>
      <summary>{path}</summary>
      <textarea rows={10} aria-label={`说明 ${path}`} value={files[path] ?? ''}
        onChange={e => update({ ...draft, files: { ...files, [path]: e.target.value } })}/>
    </details>)}
  </>;
}
