import { useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { hasNews, onlineMark } from '@polyforge/contract';
import type { ShareRow, Skill, SkillDraft } from '@polyforge/contract';
import { hasOnlineShare, shareAuthor, useShares } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, ErrorDetail, ListSearch, PageTabs, SharedPage, toast, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import type { DraftEditorHost } from '../../versions/DraftEditor.tsx';
import { savedToast } from '../../versions/VersionHistory.tsx';
import { skillTexts, useSkills } from '../skills.ts';
import { SkillDetail } from './SkillDetail.tsx';
import { SkillEditor, skillDraftName, skillDropLabel } from './SkillEditor.tsx';
import type { SkillSaved } from './SkillEditor.tsx';
import { SkillFace } from './SkillFace.tsx';
import '../../agents/page/agents-page.css';
import './skills-page.css';

const listWidth = 760;

function SkillTags({ skill, shareRows }: { skill: Skill; shareRows: readonly ShareRow[] }) {
  const news = hasNews('skill', skill.origin, shareRows, skill.shared);
  const published = onlineMark('skill', skill.shared, skill.id, shareRows).length > 0;
  return <>
    {news ? <span className="pf-tag" data-tone="blue">有新版本</span>
      : skill.news ? <span className="pf-tag" data-tone="blue">官方有更新</span>
      : (skill.builtin || skill.origin) && skill.version ? <span className="pf-tag">改过</span> : null}
    {published && <span className="pf-tag" data-tone="green">已公开</span>}
  </>;
}

export function SkillsPage({ icon: Icon, onOpenHubs, ...session }: DraftEditorHost & { icon: ComponentType<{ name: 'search' }>; onOpenHubs: () => void }) {
  const { skills, drafts, error, change, reload, latestDraft } = useSkills();
  const shares = useShares('skill');
  const page = useRef<HTMLElement>(null);
  const [tab, setTab] = useState<'local' | 'hub'>('local');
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
  const found = skills.filter(row => {
    const author = row.origin ? shareAuthor(row.origin, shares.rows, 'skill') : '';
    return `${row.name}\n${row.id}\n${row.note}\n${row.when}\n${author}`.toLowerCase().includes(words);
  });
  const kinds = [
    { label: '来自 AIHub', rows: found.filter(row => !row.builtin && Boolean(row.origin)) },
    { label: '自己建的', rows: found.filter(row => !row.builtin && !row.origin) },
    { label: '能改', rows: found.filter(row => row.builtin && !row.fixed) },
    { label: '只能看', rows: found.filter(row => row.fixed) },
  ].filter(({ rows }) => rows.length);
  const unsaved = skillTexts.useUnsaved(drafts);

  const edit = (id?: string) => void opening.run(async () => {
    if (id && skillTexts.holds(id)) return setEditing(id);
    const opened = await change({ action: 'draft', id });
    setEditing(opened?.saved);
  });

  function saved(target: Skill | undefined, result: SkillSaved) {
    setEditing(undefined);
    if (result.id) setSelected(result.id);
    toast(savedToast({ builtin: target?.builtin ?? false, origin: target?.origin }, result, '没有改动，不多一个版本。'));
  }

  function leave() {
    setEditing(undefined);
    if (page.current!.clientWidth < listWidth) setSelected(undefined);
  }

  const switchTab = (next: 'local' | 'hub') => {
    setTab(next);
    if (next === 'hub') shares.reload();
  };

  const deletingShared = Boolean(deleting.subject && hasOnlineShare('skill', deleting.subject.id, deleting.subject.shared, shares.rows, shares.error));
  const deletePoints = [
    '已经打开的会话不受影响。',
    `历史版本${drafts.some(row => row.id === deleting.subject?.id) ? '、没保存的修改' : ''}、编辑它的聊天和各工具里的链接一起删掉；你自己换过的链接不动。`,
    ...(deletingShared ? ['AIHub 上公开的那份还在，要撤下请到「AIHub 公开」。'] : []),
  ];
  const dropTitle = dropping.subject ? `${skillDropLabel(dropping.subject)}「${skillDraftName(dropping.subject, skills)}」？` : '';
  const dropPoints = [dropping.subject?.fresh
    ? '这份草稿和这里的聊天都会删掉。'
    : '没保存的修改会删掉，已保存的不受影响。聊天留着，下次编辑接着用。'];

  return <main ref={page} className="agents-page" aria-label="技能">
    {draft ? <div className="agents-content agents-content-editor">
      <SkillEditor key={draft.id} {...session} skill={edited} draft={draft} change={change} reload={reload}
        latestDraft={() => latestDraft(draft.id)}
        onSaved={result => saved(edited, result)}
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
      <PageTabs className="share-tabs" label="查看范围" value={tab} onChange={switchTab} tabs={[
        { id: 'local', label: '本机', count: skills.length },
        { id: 'hub', label: 'AIHub 公开', count: shares.hubs.length ? shares.rows.length : undefined },
      ]} />
      {tab === 'hub' ? <SharedPage kind="skill" shares={shares} onOpenSettings={onOpenHubs} localItems={skills}
        onInstalled={() => reload()}
        onGoLocal={id => {
          setTab('local');
          setSelected(id);
        }}
        renderContent={content => <div className="skills-cols">
          <section className="agents-card skills-when" aria-label="什么时候用"><header><h2>什么时候用</h2></header><p>{content.when}</p></section>
          <section className="agents-card skills-body" aria-label="正文"><header><h2>正文</h2></header><FoldedMarkdown text={content.text} asWritten /></section>
        </div>} /> : <>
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
            {rows.map(row => {
              const desc = row.note || row.when;
              const sub = row.origin ? `${shareAuthor(row.origin, shares.rows, 'skill')}公开${desc ? ` · ${desc}` : ''}` : desc;
              return <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === skill} onClick={() => setSelected(row.id)}>
                <SkillFace name={row.name} own={!row.builtin} />
                <span className="agents-row-name"><strong>{row.name}</strong><SkillTags skill={row} shareRows={shares.rows} /></span>
                <small>{sub}</small>
              </button>;
            })}
          </section>)}
          {!kinds.length && <p className="agents-empty">没有匹配的技能。</p>}
        </nav>
        <SkillDetail key={skill.id} skill={skill} shares={shares} change={change} onReload={reload} opening={opening.busy}
          onEdit={() => edit(skill.id)} onDelete={() => deleting.ask(skill)} onBack={() => setSelected(undefined)} />
      </div>}
      </>}
    </div>}
    <ConfirmActionDialog action={deleting} title={`删除「${deleting.subject?.name}」？`}
      points={deletePoints}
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
