import { useState, useSyncExternalStore } from 'react';
import type { Agent, AgentChange, Workspace } from '@polyforge/contract';
import { useBackLayer } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, Dialog, ErrorDetail, Field, ListSearch, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import { agentKinds } from '../AgentMenu.tsx';
import { useAgents } from '../agents.ts';
import type { AgentsClient, AgentsIcon } from '../agents.ts';
import { keepPromptDraft } from '../drafts.ts';
import { AgentDetail, agentLimits, promptProblem } from './AgentDetail.tsx';
import './agents-page.css';

const oneColumn = '(max-width: 900px)';
const watchWidth = (change: () => void) => {
  const media = matchMedia(oneColumn);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
};

export function AgentsPage({ client, icon: Icon, onStart, ...detail }: {
  client: AgentsClient;
  icon: AgentsIcon;
  workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  sessionDefaults?: readonly SettingsHarnessDefaults[];
  publicSessions: boolean;
  onStart: (agent: string, cwd?: string) => void;
}) {
  const { agents, error, change, reload } = useAgents(client);
  const narrow = useSyncExternalStore(watchWidth, () => matchMedia(oneColumn).matches);
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const deleting = useConfirmAction<Agent>();
  const agent = agents.find(row => row.id === selected) ?? (narrow ? undefined : agents[0]);
  const back = () => setSelected(undefined);
  useBackLayer('panel-level', narrow && Boolean(agent), back);
  const words = query.trim().toLowerCase();
  const kinds = agentKinds(agents.filter(({ name, note }) => `${name}\n${note}`.toLowerCase().includes(words)));

  return <main className="agents-page" aria-label="智能体">
    <div className="agents-content">
      <header className="agents-head"><h1>智能体</h1>{agents.length > 0 && <>
        <span className="agents-count">{agents.length}</span>
        <Button kind="primary" onClick={() => setCreating(true)}>新建智能体</Button></>}</header>
      {error ? <div className="agents-error"><ErrorDetail className="desktop-form-error">{error}</ErrorDetail><Button onClick={reload}>重试</Button></div>
        : !agents.length && <p className="agents-empty" role="status">正在读取智能体…</p>}
      {agents.length > 0 && <div className="agents-layout" data-detail={agent ? '' : undefined}>
        <nav className="agents-list" aria-label="智能体列表">
          <div className="list-toolbar"><ListSearch label="搜索智能体" value={query} onChange={setQuery} icon={<Icon name="search" />} /></div>
          {kinds.map(({ label, rows }) => <section key={label} aria-label={label}><h2>{label}</h2>
            {rows.map(row => <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === agent} onClick={() => setSelected(row.id)}>
              <span className="agents-row-name"><strong>{row.name}</strong>{row.access === 'look' && <span className="pf-tag">只看</span>}</span>
              {row.note && <small>{row.note}</small>}</button>)}
          </section>)}
          {!kinds.length && <p className="agents-empty">没有匹配的智能体。</p>}
        </nav>
        {agent && <AgentDetail key={agent.id} {...detail} agent={agent} icon={Icon} change={change} onStart={onStart} onCopied={setSelected}
          onDelete={() => deleting.ask(agent)} onBack={narrow ? back : undefined} />}
      </div>}
    </div>
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`} points={['已经打开的会话不受影响。']} confirmLabel="删除"
      onConfirm={async ({ id }) => {
        await change({ action: 'delete', id });
        keepPromptDraft(id);
      }} done={back} />
    {creating && <NewAgent change={change} onClose={() => setCreating(false)} onSaved={id => {
      setCreating(false);
      setSelected(id);
    }} />}
  </main>;
}

function NewAgent({ change, onSaved, onClose }: {
  change: (input: AgentChange) => Promise<string | undefined>; onSaved: (id?: string) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState({ name: '', note: '', prompt: '' });
  const saving = useAction();
  const problem = promptProblem(draft.prompt);
  const field = (key: keyof typeof draft) => ({ value: draft[key], readOnly: saving.busy,
    onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [key]: event.target.value }) });
  return <Dialog size="large" title="新建智能体" onClose={onClose}
    onSubmit={() => void saving.run(async () => onSaved(await change({ action: 'create',
      agent: { name: draft.name.trim(), note: draft.note.trim(), prompt: draft.prompt } })))}
    footer={<><Button onClick={onClose}>取消</Button>
      <Button kind="primary" type="submit" busy={saving.busy} disabled={!draft.name.trim() || !draft.prompt.trim() || Boolean(problem)}>保存</Button></>}>
    <Field label="名字"><input {...field('name')} maxLength={agentLimits.name} placeholder="例如：检查接口" /></Field>
    <Field label="一句说明"><input {...field('note')} maxLength={agentLimits.note} placeholder="选智能体时显示在名字下面" /></Field>
    <Field label="提示词" hint="每次用它开会话，都会先带上这段话。" error={problem}>
      <textarea {...field('prompt')} rows={7} placeholder="写清楚它负责什么、怎么做、不要做什么" /></Field>
    {saving.error && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
  </Dialog>;
}
