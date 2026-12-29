import { useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, Workspace } from '@polyforge/contract';
import { BackIcon, Button, ErrorDetail, GroupField, InlineGroup, InlineSwitch, toast, useAction, useClosed, useInlineGroup } from '@polyforge/ui/kit/components';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import type { AgentsIcon } from '../agents.ts';
import { keepPromptDraft, promptSaved, usePromptDraft } from '../drafts.ts';
import { MenuPopup, MenuRow } from '../MenuPopup.tsx';
import { AgentPicks } from './AgentPicks.tsx';

export const agentLimits = { name: 60, note: 120 };
const promptLimit = 20_000;
export const promptProblem = (text: string) => text.length > promptLimit ? `提示词最多 ${promptLimit} 字，现在 ${text.length} 字。` : '';
type Edit = Extract<AgentChange, { action: 'change' }>['change'];
const projectsOf = ({ bindings }: Workspace) =>
  bindings.flatMap(({ profile, projects }) => projects.map(project => `${profile}·${project}`)).join(' ') || '未配置项目';

export function AgentDetail({ agent, icon, workspaces, harnessCatalogs, sessionDefaults, publicSessions, change, onStart, onCopied, onDelete, onBack }: {
  agent: Agent; icon: AgentsIcon; workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[]; publicSessions: boolean;
  change: (input: AgentChange) => Promise<string | undefined>;
  onStart: (agent: string, cwd?: string) => void; onCopied: (id?: string) => void; onDelete: () => void; onBack?: () => void;
}) {
  const { id, builtin, ...own } = agent;
  const [anchor, setAnchor] = useState<HTMLElement>();
  const copying = useAction();
  const closed = useClosed();
  const save = async (edit: Edit) => {
    try { await change({ action: 'change', id, change: edit }); }
    catch (error) {
      if (closed.current) toast(`「${own.name}」没存上：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const start = (cwd?: string) => () => {
    setAnchor(undefined);
    onStart(id, cwd);
  };
  return <section className="agents-detail pf-inline-scope" aria-label="智能体详情">
    <header className="agents-detail-head">
      {onBack && <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />}
      {builtin ? <h1>{own.name}</h1> : <LineField className="agents-name" label="名字" value={own.name} maxLength={agentLimits.name} required
        onSave={name => save({ name })} />}
      <span className="pf-tag" data-tone={builtin ? undefined : 'blue'}>{builtin ? '内置' : '自己定义的'}</span>
      <div className="agents-actions">
        <Button kind="primary" aria-haspopup="menu" onClick={event => setAnchor(event.currentTarget)}>开始会话</Button>
        {builtin ? <Button busy={copying.busy} onClick={() => void copying.run(async () =>
          onCopied(await change({ action: 'create', agent: { ...own, name: `${own.name}（我的）` } })))}>复制一份来改</Button>
          : <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
      </div>
    </header>
    {copying.error && <ErrorDetail className="desktop-form-error">{copying.error}</ErrorDetail>}
    {builtin ? <p className="agents-note">{own.note}</p>
      : <LineField label="一句说明" value={own.note} maxLength={agentLimits.note} onSave={note => save({ note })} />}
    <AgentPicks agent={agent} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onChange={picks => save({ picks })} />
    <InlineSwitch className="agents-share" label="公开给队友" description="用它开的会话，队友能找到、能写信，也看得到它在不在忙。给它写信的人还能看到处理那封信时的最新一句话，别的对话看不到。"
      checked={own.public ?? publicSessions} onChange={shared => save({ public: shared })} />
    <section aria-label="提示词"><h2>提示词</h2>
      {builtin ? <div className="agents-prompt">{own.prompt}</div> : <PromptEditor id={id} saved={own.prompt} onSave={prompt => save({ prompt })} />}
    </section>
    {anchor && <MenuPopup anchor={anchor} label="在哪个工作空间干活？" onClose={() => setAnchor(undefined)}>
      <p aria-hidden="true">在哪个工作空间干活？</p>
      {workspaces.map(workspace => <MenuRow key={workspace.path} icon={icon} name="folder" title={workspace.name} note={projectsOf(workspace)}
        run={start(workspace.path)} />)}
      {workspaces.length > 0 && <hr />}
      <MenuRow icon={icon} name="session" title="不用工作空间" note="在主机根目录打开" run={start()} />
    </MenuPopup>}
  </section>;
}

function LineField({ label, value, maxLength, required, className, onSave }: {
  label: string; value: string; maxLength: number; required?: boolean; className?: string; onSave: (value: string) => Promise<void>;
}) {
  return <InlineGroup single keepOnLeave layout="bare" label={label} className={className} values={{ value }}
    validate={draft => required && !draft.value ? `请填写${label}。` : undefined} onSave={draft => onSave(draft.value)}>
    <SaveOnLeave><GroupField name="value" label={label} placeholder={label} maxLength={maxLength} /></SaveOnLeave>
  </InlineGroup>;
}

function SaveOnLeave({ children }: { children: ReactNode }) {
  const { save } = useInlineGroup();
  return <div onBlur={save}>{children}</div>;
}

function PromptEditor({ id, saved, onSave }: { id: string; saved: string; onSave: (prompt: string) => Promise<void> }) {
  const draft = usePromptDraft(id);
  const text = draft ?? saved;
  const saving = useAction();
  const problem = promptProblem(text);
  const error = problem || saving.error;
  return <>
    <textarea className="pf-inline-input agents-prompt" aria-label="提示词" placeholder="写清楚它负责什么、怎么做、不要做什么" spellCheck={false}
      value={text} readOnly={saving.busy} onChange={event => keepPromptDraft(id, event.target.value === saved ? undefined : event.target.value)} />
    {error && <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>}
    <div className="agents-prompt-foot">
      {saving.done && draft === undefined && <span role="status">{saving.done.text}</span>}
      <Button busy={saving.busy} disabled={draft === undefined || !text.trim() || Boolean(problem)} onClick={() => void saving.run(async () => {
        await onSave(text);
        promptSaved(id, text);
      }, { done: '已保存。' })}>保存</Button>
    </div>
  </>;
}
