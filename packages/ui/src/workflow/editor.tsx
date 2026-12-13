import { useEffect, useState } from 'react';
import { LANE_FORMAT, type LaneClient, type LaneEntry, type LaneFiles } from '@polyforge/contract';
import { formatLane, laneName, splitLane, validateHeader } from '@polyforge/workflow/model';
import { LaneGraph } from './graph.tsx';
import { LaneForm, type Draft } from './form.tsx';

export type WorkflowEditorProps = { client: LaneClient; readOnly?: boolean; registry?: boolean; onAnalyze?: (lane: string) => void };

function template(lane: string): Draft {
  return {
    header: {
      format: LANE_FORMAT, lane, summary: lane,
      steps: [{ id: 'start', run: 'session', brief: 'steps/start.md' }],
    },
    files: {},
    body: ['目标', '正常路径', '步骤', '何时问人', '硬底线', '返工与停票'].map(title => `## ${title}\n\n`).join(''),
  };
}

const labels = { factory: '工厂', workspace: '本工作空间', registry: 'AIHub 可安装' };

export function WorkflowEditor({ client, readOnly, registry = true, onAnalyze }: WorkflowEditorProps) {
  const [query, filter] = useState('');
  const [entries, setEntries] = useState<LaneEntry[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const lane = draft?.header.lane;
  const local = (id: string) => entries.some(e => e.name === id && e.source === 'workspace');
  const exists = (id: string) => entries.some(e => e.name === id && e.source !== 'registry');
  useEffect(() => {
    setDraft(undefined);
    client.list().then(setEntries, err => setError(String(err)));
  }, [client]);

  async function act(operation: () => Promise<string>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setMessage(await operation());
    } catch (err) {
      setError(String(err));
    } finally { setBusy(false); }
  }
  async function open(id: string) {
    const { header, files } = await client.read(id);
    setDraft({ header, files, body: splitLane(files['LANE.md']).body });
    return '';
  }
  async function create(copy: boolean) {
    const id = laneName(name.trim());
    if (exists(id)) throw new Error('该名称已存在');
    if (copy && lane) {
      await client.copy(lane, id);
      setEntries(await client.list());
      await open(id);
    } else setDraft(template(id));
    setName('');
    return copy ? '已复制' : '新建后请保存';
  }
  async function save({ header, body, files }: Draft) {
    const md = formatLane(header, body);
    validateHeader(md, Object.keys(files), header.lane);
    const selected: LaneFiles = { 'LANE.md': md };
    for (const step of header.steps) if (step.brief) selected[step.brief] = files[step.brief];
    await client.write(header.lane, selected);
    setEntries(await client.list());
    return '已保存到本工作空间';
  }
  async function install({ name: id, version }: LaneEntry) {
    if (local(id) && !confirm(`覆盖本工作空间的 ${id}？`)) return '';
    await client.install(id, version);
    setEntries(await client.list());
    await open(id);
    return `已安装 ${id} v${version}`;
  }
  return <fieldset disabled={busy} style={{ border: 0, minWidth: 0 }} className="lane-editor">
    <style>{`.lane-editor textarea{display:block;box-sizing:border-box;width:100%;font:inherit;font-family:monospace}
      .lane-editor :is(button,label,details){margin:4px;display:inline-block}
      .lane-editor details,.lane-editor label:has(textarea){display:block}
      .lane-editor :is(input,select){margin-inline-start:6px;max-width:100%}
      .lane-editor fieldset{min-width:0;margin-block:8px;border:1px solid currentColor;border-radius:6px}`}</style>
    {(!readOnly || !lane) && <nav className="wf-list" aria-label="工作流列表">
      <input aria-label="搜索工作流" type="search" placeholder="搜索工作流" value={query} onChange={e => filter(e.target.value)} />
      <section aria-label="已安装">
      {!entries.length && !error && <p>还没有工作流：新建一条，或在工作空间的 .polyforge/workflows/ 里加一条。</p>}
    {(['factory', 'workspace', 'registry'] as const).filter(source => source !== 'registry' || registry && !readOnly).map(source => <div key={source}>
      <strong>{labels[source]}</strong>
      {entries.filter(row => row.source === source && row.name.toLowerCase().includes(query.trim().toLowerCase())).map(row => source === 'registry'
        ? <button key={row.name} onClick={() => act(() => install(row))}>安装 {row.name} v{row.version}</button>
        : <button key={row.name} aria-pressed={lane === row.name} onClick={() => act(() => open(row.name))}>{row.name}{readOnly && source === 'workspace' && ' · 本地'}</button>)}
    </div>)}
    </section></nav>}
    {!readOnly && <><label>新车道名<input value={name} onChange={e => setName(e.target.value)}/></label>
    <button onClick={() => act(() => create(false))}>新建</button>
    <button disabled={!lane || !exists(lane)} onClick={() => act(() => create(true))}>复制</button></>}
    <div role="status">{message}</div>
    {error && <p role="alert">{error} <button onClick={() => act(async () => { setEntries(await client.list()); return ''; })}>重试</button></p>}
    {draft && lane && <>
      <section aria-label="工作流详情">
      <h3>{lane}</h3>
      {exists(lane) && onAnalyze && <button onClick={() => onAnalyze(lane)}>分析</button>}
      {readOnly ? <>
        <button data-back-action onClick={() => setDraft(undefined)}>返回列表</button>
        <section aria-label={`${lane} 步骤图`}><LaneGraph steps={draft.header.steps}/></section>
        <p>{draft.header.summary}</p><pre>{draft.body}</pre>
        {draft.header.steps.map(step => <details key={step.id}><summary>{step.id}</summary>
          {step.access && <pre>{JSON.stringify(step.access, null, 2)}</pre>}
          {step.brief && <pre>{draft.files[step.brief]}</pre>}
        </details>)}
      </> : <>
      <button onClick={() => act(() => save(draft))}>保存</button>
      {registry && <button disabled={!exists(lane)} onClick={() => act(async () => {
        const result = await client.publish(lane);
        setEntries(await client.list());
        return `已发布 ${result.name} v${result.version}`;
      })}>发布</button>}
      <button disabled={!local(lane)} onClick={() => act(async () => {
        if (!confirm(`删除 ${lane} 的工作空间副本？`)) return '';
        await client.reset(lane);
        setDraft(undefined);
        setEntries(await client.list());
        return '已恢复';
      })}>恢复</button>
      <LaneForm key={lane} draft={draft} update={next => { setDraft(next); setMessage(''); }}/>
      </>}
      </section>
    </>}
  </fieldset>;
}
