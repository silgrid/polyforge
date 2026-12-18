import { useEffect, useRef, useState } from 'react';
import type { LaneDraft, LaneDraftHeader, LaneDraftUpdate, LaneFiles, LaneStep } from '@polyforge/contract';
import { formatLane, laneName, parseHeader, relativeFile, splitLane } from '@polyforge/workflow/model';
import { Button, Field } from '../kit/components/index.ts';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { LaneGraph } from './graph.tsx';
import { RUNS, modelLine, runText } from './model.ts';
import type { WorkflowModels } from './types.ts';
export type StepIssues = { id?: string; budget?: string; brief?: string; back?: string };
export type DraftIssues = { name?: string; summary?: string; empty?: string; step: Record<number, StepIssues> };
const idPattern = /^[a-z][a-z0-9-]*$/, budgetPattern = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/;
function safePath(path: string) { try { relativeFile(path); return true; } catch { return false; } }
export function validateDraft(draft: Pick<LaneDraft, 'kind' | 'name' | 'summary' | 'base' | 'header' | 'files'>, existing: readonly string[]): DraftIssues {
  const issues: DraftIssues = { step: {} }, name = draft.name;
  if (!name.trim()) issues.name = '请填写工作流名称';
  else if (!idPattern.test(name)) issues.name = '名称需以小写字母开头，只含小写字母、数字和连字符';
  else {
    try { laneName(name); } catch { issues.name = '名称需以小写字母开头，只含小写字母、数字和连字符'; }
    if (!issues.name && existing.includes(name) && !(draft.kind === 'edit' && draft.base?.name === name)) issues.name = '已有同名工作流或草稿，请换一个名称';
  }
  if (!draft.summary.trim()) issues.summary = '请填写说明';
  const steps = draft.header.steps, ids = steps.map(step => step.id);
  if (!steps.length) issues.empty = '至少需要一个步骤';
  steps.forEach((step, index) => {
    const local: StepIssues = {};
    if (!step.id) local.id = '请填写步骤名';
    else if (step.id === 'session') local.id = '步骤名 session 为手动领取保留名，请换一个';
    else if (!idPattern.test(step.id)) local.id = '步骤名需以小写字母开头，只含小写字母、数字和连字符';
    else if (ids.filter(id => id === step.id).length > 1) local.id = '步骤名不能重复';
    if (step.budget && (!budgetPattern.test(step.budget) || !/[1-9]/.test(step.budget))) local.budget = '时限示例：30m 或 1h，或使用 s / ms';
    if (step.run === 'session' && !step.brief) local.brief = '会话步骤需要填写说明路径';
    if (step.brief && !safePath(step.brief)) local.brief = '说明路径需为安全的相对路径';
    else if (step.brief && !(step.brief in draft.files)) local.brief = `缺少说明文件：${step.brief}`;
    const missing = (step.back ?? []).filter(target => !ids.includes(target));
    if (missing.length) local.back = `返工目标 ${missing.join('、')} 不存在，请修正或移除`;
    if (Object.keys(local).length) issues.step[index] = local;
  });
  return issues;
}
export function issueList(issues: DraftIssues, steps: readonly LaneStep[]) {
  const list: string[] = [];
  if (issues.name) list.push(issues.name);
  if (issues.summary) list.push(issues.summary);
  if (issues.empty) list.push(issues.empty);
  for (const [index, local] of Object.entries(issues.step)) {
    const label = steps[Number(index)]?.id || `步骤 ${Number(index) + 1}`;
    for (const message of Object.values(local)) if (message) list.push(`${label}：${message}`);
  }
  return list;
}
function withPatch(step: LaneStep, patch: Partial<LaneStep>): LaneStep {
  const next = { ...step } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) { if (value === undefined) delete next[key]; else next[key] = value; }
  return next as LaneStep;
}
function withBack(step: LaneStep, back: string[]): LaneStep {
  const next = { ...step };
  if (back.length) next.back = back; else delete next.back;
  return next;
}
export function LaneForm({ draft, models, existingNames, change, nameError }: {
  draft: LaneDraft; models?: WorkflowModels; existingNames: readonly string[]; change: (patch: LaneDraftUpdate) => void; nameError?: string;
}) {
  const { header, files, body } = draft, steps = header.steps, issues = validateDraft(draft, existingNames);
  const [selected, setSelected] = useState(0);
  const [note, setNote] = useState('');
  const [yaml, setYaml] = useState<string>();
  const [yamlError, setYamlError] = useState('');
  const renameRef = useRef<{ index: number; applied: string; current: string } | undefined>(undefined);
  useEffect(() => { if (selected >= steps.length) setSelected(Math.max(0, steps.length - 1)); }, [steps.length, selected]);
  const step = steps[selected], stepIssue = issues.step[selected] ?? {};
  const setSteps = (next: LaneStep[], extra?: LaneDraftUpdate) => change({ header: { ...header, steps: next }, ...extra });
  function editStep(index: number, patch: Partial<LaneStep>, extra?: LaneDraftUpdate) {
    setSteps(steps.map((item, at) => at === index ? withPatch(item, patch) : item), extra);
  }
  function addStep() { const next = [...steps, { id: '', run: 'session' as const }]; setSteps(next); setSelected(next.length - 1); setNote(''); }
  function renameStep(index: number, value: string) {
    const prev = steps[index].id; let ctx = renameRef.current;
    if (!ctx || ctx.index !== index || ctx.current !== prev) ctx = { index, applied: prev, current: prev };
    const valid = !!value && value !== 'session' && idPattern.test(value) && !steps.some((item, at) => at !== index && item.id === value);
    const source = ctx.applied; let fixed = false;
    const next = steps.map((item, at) => {
      if (at === index) return { ...item, id: value };
      if (!valid || source === value || !item.back?.includes(source)) return item;
      fixed = true; return withBack(item, item.back.map(target => target === source ? value : target));
    });
    ctx.current = value; if (valid && value !== source) ctx.applied = value; renameRef.current = ctx; setSteps(next);
    if (fixed) setNote(`已修正返工引用：${source || '未命名'} → ${value || '未命名'}`);
  }
  function removeStep(index: number) {
    const removed = steps[index].id; let fixed = false;
    const next = steps.filter((_, at) => at !== index).map(item => {
      if (!item.back?.some(target => target === removed)) return item;
      fixed = true; return withBack(item, item.back.filter(target => target !== removed));
    });
    setSteps(next); setSelected(Math.max(0, Math.min(index, next.length - 1)));
    setNote(fixed ? `已移除指向 ${removed || '未命名'} 的返工引用` : '');
  }
  function move(index: number, offset: number) {
    const next = steps.slice(); next.splice(index + offset, 0, ...next.splice(index, 1));
    setSteps(next); setSelected(index + offset);
  }
  function changeBrief(value: string) {
    if (!step) return;
    if (!value) { editStep(selected, { brief: undefined }); return; }
    const oldPath = step.brief, nextFiles: LaneFiles = { ...files };
    if (safePath(value) && !(value in nextFiles)) nextFiles[value] = oldPath && oldPath in files ? files[oldPath] : '';
    editStep(selected, { brief: value }, { files: nextFiles });
  }
  function applyYaml() {
    try {
      const raw = `---\n${yaml ?? splitLane(formatLane(header, '')).yaml}\n---\n`;
      const parsed = parseHeader(raw) as LaneDraftHeader;
      change({ name: parsed.lane, summary: parsed.summary, header: parsed });
      setYaml(undefined); setYamlError(''); setNote('已应用完整 YAML 头');
    } catch (error) { setYamlError(error instanceof Error ? error.message : String(error)); }
  }
  return <>
    <div className="wf-basic">
      <Field label="工作流名称" error={issues.name ?? nameError}><input aria-label="工作流名称" value={draft.name} placeholder="例如 docs-review"
        onChange={event => change({ name: event.target.value, header: { ...header, lane: event.target.value } })}/></Field>
      <Field label="说明" error={issues.summary}><textarea aria-label="说明" rows={3} value={draft.summary} placeholder="这个工作流要完成什么？"
        onChange={event => change({ summary: event.target.value, header: { ...header, summary: event.target.value } })}/></Field>
    </div>
    <h2 className="wf-line">流程预览 <small>点击或用方向键选择步骤</small></h2>
    <LaneGraph steps={steps} selected={selected} onSelect={setSelected} models={models}/>
    <h2 className="wf-line">步骤详情 <Button className="wf-add" onClick={addStep}>添加步骤</Button></h2>
    <div className="wf-chips" aria-label="步骤列表">
      {!steps.length && <p className="wf-empty">还没有步骤。可以手动添加，也可以请 AI 起草。</p>}
      {steps.map((item, index) => <button key={index} type="button" className="wf-chip" aria-pressed={index === selected}
        onClick={() => setSelected(index)}>{index + 1}. {item.id || '未命名'}</button>)}
    </div>
    {note && <p className="wf-note">{note}</p>}
    <section className="wf-detail" aria-label="步骤详情">
      {!step && <p className="wf-empty">尚未选择步骤。</p>}
      {step && <>
        <div className="wf-fields">
          <Field label="步骤名" error={stepIssue.id}><input aria-label="步骤名" value={step.id} placeholder="步骤名" onChange={event => renameStep(selected, event.target.value)}/></Field>
          <Field label="执行方式"><select aria-label="执行方式" value={step.run} onChange={event => {
            const run = event.target.value as LaneStep['run'];
            editStep(selected, run === 'tool:publish' || run === 'tool:merge' ? { run, brief: undefined } : { run });
          }}>{RUNS.map(run => <option key={run} value={run}>{runText[run]}</option>)}</select></Field>
          <Field label="时限" hint="留空使用主机默认" error={stepIssue.budget}><input aria-label="时限" value={step.budget ?? ''} placeholder="主机默认"
            onChange={event => editStep(selected, { budget: event.target.value || undefined })}/></Field>
          <Field label="返工到" hint="逗号分隔现存步骤名" error={stepIssue.back}><input aria-label="返工到" value={(step.back ?? []).join(', ')} placeholder="无"
            onChange={event => { const back = event.target.value.split(/[,，]/).map(value => value.trim()).filter(Boolean); editStep(selected, { back: back.length ? back : undefined }); }}/></Field>
        </div>
        <p className="wf-model">{modelLine(step, models)}</p>
        <Field label={step.run === 'tool:sync' ? '冲突处理说明路径（可选）' : '说明路径'} error={stepIssue.brief}>
          <input aria-label="说明路径" value={step.brief ?? ''} placeholder={step.run === 'tool:sync' ? '冲突时说明（可选）' : '如 steps/build.md'} onChange={event => changeBrief(event.target.value)}/>
        </Field>
        {step.brief && safePath(step.brief) && <Field label={`步骤说明 ${step.brief}`}>
          <textarea aria-label={`说明 ${step.brief}`} className="wf-mono" rows={7} value={files[step.brief] ?? ''} placeholder="写清本步骤的目标、执行要求和交付内容…"
            onChange={event => change({ files: { ...files, [step.brief!]: event.target.value } })}/>
        </Field>}
        <div className="wf-detail-actions">
          <Button size="small" disabled={!selected} onClick={() => move(selected, -1)}>上移</Button>
          <Button size="small" disabled={selected >= steps.length - 1} onClick={() => move(selected, 1)}>下移</Button>
          <Button size="small" kind="danger" className="wf-push" onClick={() => removeStep(selected)}>移除此步骤</Button>
        </div>
      </>}
    </section>
    <details className="wf-advanced">
      <summary>完整 YAML 头（参数、权限与交接要求）</summary>
      <textarea aria-label="完整 YAML 头" className="wf-mono" rows={12} value={yaml ?? splitLane(formatLane(header, '')).yaml} onChange={event => setYaml(event.target.value)}/>
      <div className="wf-detail-actions"><Button size="small" onClick={applyYaml}>应用 YAML</Button>{yaml !== undefined && <small>尚未应用，保存仅使用表单中的值。</small>}</div>
      {yamlError && <p className="wf-error" role="alert">{yamlError}</p>}
    </details>
    <Field label="正文 Markdown"><textarea aria-label="正文 Markdown" className="wf-mono" rows={12} value={body} onChange={event => change({ body: event.target.value })}/></Field>
    <details className="wf-doc-preview"><summary>预览正文</summary><SafeSessionMarkdown text={body}/></details>
  </>;
}
