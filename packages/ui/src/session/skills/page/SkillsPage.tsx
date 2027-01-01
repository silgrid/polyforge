import { useRef, useState } from 'react';
import type { ComponentType } from 'react';
import type { Skill, SkillDraft } from '@polyforge/contract';
import { hasOnlineShare, isCustom, libraryTags, partitionLibrary, pickLibraryItem, shareAuthor, skillTypeRank, useShares } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, ErrorDetail, LibraryList, LibraryTags, ShareScopeTabs, SharedPage, toast, useAction, useConfirmAction, useInstalledFold, useShareTab } from '@polyforge/ui/kit/components';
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

export function SkillsPage({ icon: Icon, onOpenHubs, ...session }: DraftEditorHost & { icon: ComponentType<{ name: 'search' }>; onOpenHubs: () => void }) {
  const { skills, drafts, error, change, reload, latestDraft } = useSkills();
  const shares = useShares('skill');
  const page = useRef<HTMLElement>(null);
  const [tab, switchTab] = useShareTab(shares);
  const [installedFolded, setInstalledFolded] = useInstalledFold('skillsInstalledFolded');
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const opening = useAction();
  const deleting = useConfirmAction<Skill>();
  const dropping = useConfirmAction<SkillDraft>();
  const restarting = useConfirmAction<SkillDraft & { writesDone: () => Promise<void> }>();

  const edited = skills.find(row => row.id === editing);
  const draft = drafts.find(row => row.id === editing);
  const words = query.trim().toLowerCase();
  const found = skills.filter(row => {
    const author = row.origin ? shareAuthor(row.origin, shares) : '';
    return `${row.name}\n${row.id}\n${row.note}\n${row.when}\n${author}`.toLowerCase().includes(words);
  });
  const groupOptions = {
    name: (row: Skill) => row.name,
    builtin: (row: Skill) => row.builtin,
    origin: (row: Skill) => row.origin,
    author: (origin: NonNullable<Skill['origin']>) => shareAuthor(origin, shares),
    typeRank: skillTypeRank,
  };
  const { installed: allInstalled } = partitionLibrary(skills, groupOptions);
  const { installed, custom } = partitionLibrary(found, groupOptions);
  const visible = [...(words.length > 0 || !installedFolded ? installed : []), ...custom];
  const skill = pickLibraryItem({ selected, keyOf: row => row.id, all: skills, visible, installed: allInstalled });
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

  function renderRow(row: Skill) {
    const desc = row.note || row.when;
    const author = row.origin ? shareAuthor(row.origin, shares) : undefined;
    const sub = author ? `${author}公开${desc ? ` · ${desc}` : ''}` : desc;
    const tags = libraryTags({
      builtin: row.builtin,
      origin: row.origin,
      author,
      readOnly: Boolean(row.fixed),
      modified: Boolean((row.builtin || row.origin) && row.version),
      officialNews: Boolean(row.news),
      shareKind: 'skill',
      shareId: row.id,
      shared: row.shared,
      shareRows: shares.rows,
    });
    return <button key={row.id} type="button" className="pf-list-row" aria-pressed={row === skill} onClick={() => setSelected(row.id)}>
      <SkillFace name={row.name} own={isCustom(row)} />
      <span className="agents-row-name"><strong>{row.name}</strong><LibraryTags tags={tags} /></span>
      <small>{sub}</small>
    </button>;
  }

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
  const draftRows = unsaved.length > 0 ? unsaved.map(row => {
    const label = skillDraftName(row, skills);
    return <div key={row.id} className="agents-draft" role="group" aria-label={label}>
      <span className="agents-row-name"><strong>{label}</strong><span className="pf-tag">{row.fresh ? '新建' : '修改'}</span></span>
      <Button size="small" onClick={() => setEditing(row.id)}>继续编辑</Button>
      <Button size="small" kind="danger-outline" onClick={() => dropping.ask(row)}>丢弃</Button>
    </div>;
  }) : undefined;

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
        {skills.length > 0 && <Button kind="primary" busy={opening.busy} onClick={() => edit()}>新建技能</Button>}
      </header>
      <ShareScopeTabs tab={tab} localCount={skills.length} shares={shares} onChange={switchTab} />
      {tab === 'hub' ? <SharedPage kind="skill" shares={shares} onOpenSettings={onOpenHubs} localItems={skills}
        onInstalled={() => reload()}
        onGoLocal={id => {
          switchTab('local');
          setInstalledFolded(false);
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
        <LibraryList ariaLabel="技能列表"
          intro={<p className="agents-note">AI 遇到对应的事就照它做，Claude Code、Pi、Codex、Antigravity 共用。</p>}
          searchLabel="搜索技能" query={query} onQuery={setQuery} searchIcon={<Icon name="search" />}
          drafts={draftRows} installed={installed} custom={custom}
          folded={installedFolded} onToggleFold={() => setInstalledFolded(!installedFolded)}
          renderRow={renderRow} emptyCustom="暂无自定义技能，点右上角「新建技能」创建。" emptySearch="没有匹配的技能。" />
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
