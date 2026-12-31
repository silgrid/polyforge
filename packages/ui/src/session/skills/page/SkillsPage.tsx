import { useRef, useState } from 'react';
import type { ComponentType } from 'react';
import type { Skill, SkillDraft } from '@polyforge/contract';
import { Button, ConfirmActionDialog, ErrorDetail, ListSearch, toast, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import type { DraftEditorHost } from '../../versions/DraftEditor.tsx';
import { inUseText, versionName } from '../../versions/VersionHistory.tsx';
import { skillTexts, useSkills } from '../skills.ts';
import { SkillDetail } from './SkillDetail.tsx';
import { SkillEditor, skillDraftName, skillDropLabel } from './SkillEditor.tsx';
import type { SkillSaved } from './SkillEditor.tsx';
import { SkillFace } from './SkillFace.tsx';
import '../../agents/page/agents-page.css';
import './skills-page.css';

const listWidth = 760;

function ChangedTag({ skill: { builtin, version, news } }: { skill: Skill }) {
  if (news) return <span className="pf-tag" data-tone="blue">官方有更新</span>;
  return builtin && version && <span className="pf-tag">改过</span>;
}

export function SkillsPage({ icon: Icon, ...session }: DraftEditorHost & { icon: ComponentType<{ name: 'search' }> }) {
  const { skills, drafts, error, change, reload, latestDraft } = useSkills();
  const page = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const opening = useAction();
  const deleting = useConfirmAction<Skill>();
  const dropping = useConfirmAction<SkillDraft>();
  const restarting = useConfirmAction<SkillDraft & { writesDone: () => Promise<void> }>();

  const skill = skills.find(row => row.id === selected) ?? skills[0];
  const edited = skills.find(row => row.id === editing);
  const draft = drafts.find(row => row.id === editing);
  const words = query.trim().toLowerCase();
  const found = skills.filter(({ id, name, note, when }) => `${name}\n${id}\n${note}\n${when}`.toLowerCase().includes(words));
  const kinds = [
    { label: '自己建的', rows: found.filter(row => !row.builtin) },
    { label: '能改', rows: found.filter(row => row.builtin && !row.fixed) },
    { label: '只能看', rows: found.filter(row => row.fixed) },
  ].filter(({ rows }) => rows.length);
  const unsaved = skillTexts.useUnsaved(drafts);

  const edit = (id?: string) => void opening.run(async () => {
    if (id && skillTexts.holds(id)) return setEditing(id);
    const opened = await change({ action: 'draft', id });
    setEditing(opened?.saved);
  });

  function saved(builtin: boolean, { id, overwrite, version, newVersion }: SkillSaved) {
    setEditing(undefined);
    if (id) setSelected(id);
    toast(overwrite && version ? `已覆盖 ${versionName({ builtin }, version)}。`
      : newVersion ? `已保存，${inUseText({ builtin }, newVersion)}` : '没有改动，不多一个版本。');
  }

  function leave() {
    setEditing(undefined);
    if (page.current!.clientWidth < listWidth) setSelected(undefined);
  }

  const dropTitle = dropping.subject ? `${skillDropLabel(dropping.subject)}「${skillDraftName(dropping.subject, skills)}」？` : '';
  const dropPoints = [dropping.subject?.fresh
    ? '这份草稿和这里的聊天都会删掉。'
    : '没保存的修改会删掉，已保存的不受影响。聊天留着，下次编辑接着用。'];

  return <main ref={page} className="agents-page" aria-label="技能">
    {draft ? <div className="agents-content agents-content-editor">
      <SkillEditor key={draft.id} {...session} skill={edited} draft={draft} change={change} reload={reload}
        latestDraft={() => latestDraft(draft.id)}
        onSaved={result => saved(edited?.builtin ?? false, result)}
        onDrop={() => dropping.ask(draft)}
        onRestart={writesDone => restarting.ask({ ...draft, writesDone })}
        onBack={leave} />
    </div> : <div className="agents-content">
      <header className="agents-head">
        <h1>技能</h1>
        {skills.length > 0 && <>
          <span className="agents-count">{skills.length}</span>
          <Button kind="primary" busy={opening.busy} onClick={() => edit()}>新建技能</Button>
        </>}
      </header>
      {opening.error && <ErrorDetail className="desktop-form-error">{opening.error}</ErrorDetail>}
      {error ? <div className="agents-error"><ErrorDetail className="desktop-form-error">{error}</ErrorDetail><Button onClick={reload}>重试</Button></div>
        : !skills.length && <p className="agents-empty" role="status">正在读取技能…</p>}
      {skill && <div className="agents-layout" data-detail={skill.id === selected ? '' : undefined}>
        <nav className="agents-list" aria-label="技能列表">
          <p className="agents-note">AI 遇到对应的事就照它做，Claude Code、Pi、Codex、Antigravity 共用。</p>
          <div className="list-toolbar"><ListSearch label="搜索技能" value={query} onChange={setQuery} icon={<Icon name="search" />} /></div>
          {unsaved.length > 0 && <section aria-label="没保存的"><h2>没保存的</h2>
            {unsaved.map(row => {
              const label = skillDraftName(row, skills);
              return <div key={row.id} className="agents-draft" role="group" aria-label={label}>
                <span className="agents-row-name"><strong>{label}</strong><span className="pf-tag">{row.fresh ? '新建' : '修改'}</span></span>
                <Button size="small" onClick={() => setEditing(row.id)}>继续编辑</Button>
                <Button size="small" kind="danger-outline" onClick={() => dropping.ask(row)}>丢弃</Button>
              </div>;
            })}
          </section>}
          {kinds.map(({ label, rows }) => <section key={label} aria-label={label}><h2>{label}</h2>
            {rows.map(row => <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === skill} onClick={() => setSelected(row.id)}>
              <SkillFace name={row.name} own={!row.builtin} />
              <span className="agents-row-name"><strong>{row.name}</strong><ChangedTag skill={row} /></span>
              <small>{row.note || row.when}</small>
            </button>)}
          </section>)}
          {!kinds.length && <p className="agents-empty">没有匹配的技能。</p>}
        </nav>
        <SkillDetail key={skill.id} skill={skill} change={change} opening={opening.busy}
          onEdit={() => edit(skill.id)} onDelete={() => deleting.ask(skill)} onBack={() => setSelected(undefined)} />
      </div>}
    </div>}
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`}
      points={[
        '已经打开的会话不受影响。',
        `历史版本${drafts.some(row => row.id === deleting.subject?.id) ? '、没保存的修改' : ''}、编辑它的聊天和各工具里的链接一起删掉；你自己换过的链接不动。`,
      ]}
      confirmLabel="删除"
      onConfirm={({ id }) => change({ action: 'delete', id })} done={() => setSelected(undefined)} />
    <ConfirmActionDialog action={dropping} title={dropTitle} confirmLabel={dropping.subject ? skillDropLabel(dropping.subject) : ''}
      points={dropPoints}
      onConfirm={({ id }) => change({ action: 'draft-drop', id })} />
    <ConfirmActionDialog action={restarting} title={`重新编辑「${restarting.subject ? skillDraftName(restarting.subject, skills) : ''}」？`} confirmLabel="重新编辑"
      points={['没保存的修改会删掉，从现在在用的内容开始。聊天留着。']}
      onConfirm={async ({ id, writesDone }) => {
        await writesDone();
        await change({ action: 'draft-drop', id });
      }} done={({ id }) => edit(id)} />
  </main>;
}
