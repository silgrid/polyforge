import { useRef, useState } from 'react';
import type { ComponentType } from 'react';
import type { Skill } from '@polyforge/contract';
import { Button, ConfirmActionDialog, ErrorDetail, ListSearch, toast, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import type { DraftEditorHost } from '../../versions/DraftEditor.tsx';
import { inUseText } from '../../versions/VersionHistory.tsx';
import { skillTexts, useSkills } from '../skills.ts';
import { SkillDetail } from './SkillDetail.tsx';
import { SkillEditor } from './SkillEditor.tsx';
import { SkillFace } from './SkillFace.tsx';
import '../../agents/page/agents-page.css';
import './skills-page.css';

const listWidth = 760;

function ChangedTag({ skill: { version, news } }: { skill: Skill }) {
  if (news) return <span className="pf-tag" data-tone="blue">官方有更新</span>;
  return version && <span className="pf-tag">改过</span>;
}

export function SkillsPage({ icon: Icon, ...session }: DraftEditorHost & { icon: ComponentType<{ name: 'search' }> }) {
  const { skills, drafts, error, change, reload } = useSkills();
  const page = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const opening = useAction();
  const dropping = useConfirmAction<Skill>();
  const restarting = useConfirmAction<Skill & { writesDone: () => Promise<void> }>();

  const skill = skills.find(row => row.id === selected) ?? skills[0];
  const edited = skills.find(row => row.id === editing);
  const draft = drafts.find(row => row.id === editing);
  const words = query.trim().toLowerCase();
  const found = skills.filter(({ id, name, note }) => `${name}\n${id}\n${note}`.toLowerCase().includes(words));
  const kinds = [{ label: '能改', rows: found.filter(row => !row.fixed) }, { label: '只能看', rows: found.filter(row => row.fixed) }]
    .filter(({ rows }) => rows.length);
  const unsavedDrafts = skillTexts.useUnsaved(drafts);
  const unsaved = skills.filter(({ id }) => unsavedDrafts.some(row => row.id === id));

  const edit = (id: string) => void opening.run(async () => {
    if (!skillTexts.holds(id)) await change({ action: 'draft', id });
    setEditing(id);
  });
  function saved({ id }: Skill, newVersion?: string) {
    setEditing(undefined);
    setSelected(id);
    toast(newVersion ? `已保存，${inUseText({ builtin: true }, newVersion)}` : '没有改动，不多一个版本。');
  }
  function leave() {
    setEditing(undefined);
    if (page.current!.clientWidth < listWidth) setSelected(undefined);
  }

  return <main ref={page} className="agents-page" aria-label="技能">
    {edited && draft ? <div className="agents-content agents-content-editor">
      <SkillEditor key={edited.id} {...session} skill={edited} draft={draft} change={change} reload={reload}
        onSaved={newVersion => saved(edited, newVersion)} onDrop={() => dropping.ask(edited)}
        onRestart={writesDone => restarting.ask({ ...edited, writesDone })} onBack={leave} />
    </div> : <div className="agents-content">
      <header className="agents-head"><h1>技能</h1>{skills.length > 0 && <span className="agents-count">{skills.length}</span>}</header>
      {opening.error && <ErrorDetail className="desktop-form-error">{opening.error}</ErrorDetail>}
      {error ? <div className="agents-error"><ErrorDetail className="desktop-form-error">{error}</ErrorDetail><Button onClick={reload}>重试</Button></div>
        : !skills.length && <p className="agents-empty" role="status">正在读取技能…</p>}
      {skill && <div className="agents-layout" data-detail={skill.id === selected ? '' : undefined}>
        <nav className="agents-list" aria-label="技能列表">
          <p className="agents-note">AI 遇到对应的事就照它做，Claude Code、Pi、Codex、Antigravity 共用。</p>
          <div className="list-toolbar"><ListSearch label="搜索技能" value={query} onChange={setQuery} icon={<Icon name="search" />} /></div>
          {unsaved.length > 0 && <section aria-label="没保存的"><h2>没保存的</h2>
            {unsaved.map(row => <div key={row.id} className="agents-draft" role="group" aria-label={row.name}>
              <span className="agents-row-name"><strong>{row.name}</strong><span className="pf-tag">修改</span></span>
              <Button size="small" onClick={() => setEditing(row.id)}>继续编辑</Button>
              <Button size="small" kind="danger-outline" onClick={() => dropping.ask(row)}>丢弃</Button>
            </div>)}
          </section>}
          {kinds.map(({ label, rows }) => <section key={label} aria-label={label}><h2>{label}</h2>
            {rows.map(row => <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === skill} onClick={() => setSelected(row.id)}>
              <SkillFace name={row.name} />
              <span className="agents-row-name"><strong>{row.name}</strong><ChangedTag skill={row} /></span>
              <small>{row.note}</small>
            </button>)}
          </section>)}
          {!kinds.length && <p className="agents-empty">没有匹配的技能。</p>}
        </nav>
        <SkillDetail key={skill.id} skill={skill} change={change} opening={opening.busy} onEdit={() => edit(skill.id)} onBack={() => setSelected(undefined)} />
      </div>}
    </div>}
    <ConfirmActionDialog action={dropping} title={`放弃修改「${dropping.subject?.name}」？`} confirmLabel="放弃修改"
      points={['没保存的修改会删掉，已保存的不受影响。聊天留着，下次编辑接着用。']}
      onConfirm={({ id }) => change({ action: 'draft-drop', id })} />
    <ConfirmActionDialog action={restarting} title={`重新编辑「${restarting.subject?.name}」？`} confirmLabel="重新编辑"
      points={['没保存的修改会删掉，从现在在用的内容开始。聊天留着。']}
      onConfirm={async ({ id, writesDone }) => {
        await writesDone();
        await change({ action: 'draft-drop', id });
      }} done={({ id }) => edit(id)} />
  </main>;
}
