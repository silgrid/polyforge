import { useState, type FormEvent, type ReactNode } from 'react';
import { errorText, RunsScope, type WorkflowRun, type Workspace } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Field, useAction } from '@polyforge/ui/kit/components';
import { listRuns, startRun } from '../index.ts';

export type RunsPort = {
  workspaces: readonly Workspace[];
  status: (of: { value: string; wi: string }) => ReactNode;
  onOpen: (wi: string) => void;
  onQueue: () => void;
};

export function StartRun({ name, params = {}, workspaces, onOpen }: Pick<RunsPort, 'workspaces' | 'onOpen'> & { name: string; params?: Record<string, string> }) {
  const [open, setOpen] = useState(false), [cwd, setCwd] = useState<string>(), [given, setGiven] = useState<Record<string, string>>({});
  const action = useAction();
  const workspace = workspaces.find(({ path }) => path === cwd) ?? workspaces[0];
  const projects = workspace?.bindings.flatMap(({ profile, projects }) => projects.map(project => `${profile}/${project}`)) ?? [];
  function start(event: FormEvent<HTMLFormElement>) {
    const form = new FormData(event.currentTarget), text = (key: string) => String(form.get(key) ?? '');
    void action.run(async () => {
      const { id } = await startRun({ name, cwd: workspace!.path, text: text('text'), ...(text('project') && { project: text('project') }), params: given });
      setOpen(false);
      onOpen(id);
    });
  }
  return <>
    <Button kind="primary" onClick={() => { setGiven({}); setOpen(true); }}>开一次</Button>
    {open && <Dialog title={`开一次「${name}」`} size="small" onClose={() => { if (!action.busy) setOpen(false); }} onSubmit={start}
      footer={<><Button disabled={action.busy} onClick={() => setOpen(false)}>取消</Button>
        <Button type="submit" kind="primary" busy={action.busy} disabled={!workspace}>开始</Button></>}>
      <Field label="这次要做什么"><textarea name="text" rows={3} placeholder="可以不写" /></Field>
      {Object.entries(params).map(([key, value]) => <Field key={key} label={<code>{key}</code>}><input value={given[key] ?? value} onChange={event => setGiven({ ...given, [key]: event.target.value })} /></Field>)}
      <Field label="在哪个工作空间跑"><select value={workspace?.path} onChange={event => setCwd(event.target.value)}>
        {workspaces.map(({ path, name }) => <option key={path} value={path}>{name}</option>)}</select></Field>
      {projects.length > 1 && <Field key={workspace!.path} label="哪个项目" hint={Object.keys(params).length > 0 && '没改的参数，按这个项目单独设过的来'}><select name="project"><option value="">不指定（用默认设置）</option>
        {projects.map(project => <option key={project}>{project}</option>)}</select></Field>}
      <p className="wf-muted">点「开始」，直接进这个工作流的会话。有拿不准的事，它在那里问你。</p>
      {action.error && <p className="wf-error" role="alert">{action.error}</p>}
    </Dialog>}
  </>;
}

export function RunHistory({ name, status, onOpen }: Omit<RunsPort, 'workspaces'> & { name: string }) {
  const [read, setRead] = useState<{ runs?: WorkflowRun[]; error?: string }>({});
  useTopic(topics.wi(RunsScope.hub, RunsScope.project), signal => listRuns(name, signal).then(
    runs => setRead({ runs }), error => { if (!signal.aborted) setRead({ error: errorText(error) }); }), [name]);
  return <section aria-label="运行记录"><h2>运行记录</h2>
    {read.error ? <div className="wf-detail-error"><ErrorDetail>{`运行记录读取失败：${read.error}`}</ErrorDetail></div>
      : !read.runs ? <p className="wf-muted" role="status">正在读取运行记录…</p> : !read.runs.length ? <p className="wf-muted">还没跑过。</p>
      : <ol className="wf-versions">{read.runs.toSorted((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true })).map(({ id, title, state, opener, openerName, at, endedAt }) => <li key={id} className="wf-version-row">
        <div className="wf-version-main"><strong>{id}</strong>{status({ value: state, wi: id })}<span className="wf-run-title">{title}</span>
          <span className="wf-item-meta">{[openerName ? `会话「${openerName}」开的` : opener ? '会话里开的' : '从「工作流」页开的', dateMinute(at),
            endedAt && `用了 ${formatDuration(Date.parse(endedAt) - Date.parse(at), true)}`].filter(Boolean).join(' · ')}</span></div>
        <div className="wf-version-actions"><Button size="small" onClick={() => onOpen(id)}>打开</Button></div></li>)}</ol>}
  </section>;
}
