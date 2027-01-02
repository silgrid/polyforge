import type { ReactNode } from 'react';
import { errorText, hasNews, onlineMark } from '@polyforge/contract';
import type { Skill, SkillText } from '@polyforge/contract';
import { isCustom, libraryTags, readShareContent, shareAuthor } from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import { ChoiceError, LibraryHead, OfficialUpdate, ShareUpdate, toast, useClosed, useVersions, VersionDialog, VersionHistory, versionName } from '@polyforge/ui/kit/components';
import type { VersionAnswer, VersionParts } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import { readVersions } from '../skills.ts';
import type { ChangeSkill } from '../skills.ts';
import { SkillFace } from './SkillFace.tsx';
import { SkillPlaces } from './SkillPlaces.tsx';

const partTitles: Record<string, string> = { name: '名称', when: '使用场景', text: '正文' };
const parts: VersionParts<SkillText> = {
  list: ({ name, when, text }) => [
    ...(name ? [{ part: 'name', text: name }] : []),
    ...(when ? [{ part: 'when', text: when }] : []),
    { part: 'text', text },
  ],
  title: part => partTitles[part] ?? part,
};
type DetailProps = {
  skill: Skill; shares?: SharesState; change: ChangeSkill; onReload?: () => void;
  opening: boolean; onEdit: () => void; onDelete: () => void; onBack: () => void;
};

export const SkillDetail = (props: DetailProps) => props.skill.fixed
  ? <SkillSheet skill={props.skill} shares={props.shares} onBack={props.onBack}
    notice={<p className="skills-note">{props.skill.fixed}</p>} />
  : <OwnVersions {...props} />;

function OwnVersions({ skill, shares, change, onReload, opening, onEdit, onDelete, onBack }: DetailProps) {
  const closed = useClosed();
  const send = async (input: VersionAnswer) => {
    try { await change(input); }
    catch (error) {
      if (closed.current) toast(`「${skill.name}」保存失败：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const versions = useVersions(skill, readVersions, send);
  const shareNews = hasNews('skill', skill.origin, shares?.rows ?? [], skill.shared);
  const currentShared = versions.history?.versions.find(row => row.version === skill.version)?.shared;
  const published = onlineMark('skill', currentShared, skill.id, shares?.rows ?? []).length > 0;
  const notice = <>
    {skill.news && <OfficialUpdate versions={versions} />}
    {shareNews && shares && <ShareUpdate
      subject={skill} news={shareNews} shares={shares} versions={versions} onChanged={() => onReload?.()}
    />}
    {!versions.viewed && <ChoiceError versions={versions} />}
  </>;

  return <>
    <SkillSheet skill={skill} shares={shares} published={published} onBack={onBack} notice={notice}
      onEdit={onEdit} editBusy={opening} onDelete={!skill.builtin ? onDelete : undefined}
      history={<VersionHistory subject={skill} versions={versions} shares={shares} onShareChanged={onReload}
        note="此后新建的会话使用当前版本。已打开的会话中已加载的不受影响。" />} />
    <VersionDialog subject={skill} versions={versions} parts={parts} shareNews={shareNews} shares={shares}
      readShareCompare={(news, signal) => readShareContent({
        kind: 'skill', hub: news.hub, user: news.user_id, item: news.item, as: skill.id,
      }, signal).then(reply => reply.compare)}
      onShareChanged={onReload} />
  </>;
}

function SkillSheet({ skill, shares, published, notice, onEdit, editBusy, onDelete, history, onBack }: {
  skill: Skill;
  shares?: SharesState;
  published?: boolean;
  notice: ReactNode;
  onEdit?: () => void;
  editBusy?: boolean;
  onDelete?: () => void;
  history?: ReactNode;
  onBack: () => void;
}) {
  const { id, builtin, name, note, when, text, version, origin } = skill;
  const author = origin ? shareAuthor(origin, shares) : undefined;
  const showHub = Boolean(origin && (shares?.hubs.length ?? 0) > 1);
  const tags = libraryTags({
    builtin,
    origin,
    author,
    readOnly: Boolean(skill.fixed),
    modified: Boolean((builtin || origin) && version),
    officialNews: Boolean(skill.news),
    shareKind: 'skill',
    shareId: id,
    shared: skill.shared,
    published: Boolean(published),
    shareRows: shares?.rows,
  });
  const versionLabel = version || origin ? versionName(skill, version) : undefined;
  return <section className="agents-detail" aria-label="技能详情">
    <LibraryHead
      title={name}
      tags={tags}
      version={versionLabel}
      face={<SkillFace name={name} own={isCustom(skill)} />}
      note={<>{showHub ? `${origin!.hub} · ` : ''}<code>{id}</code>{note && ` · ${note}`}</>}
      onBack={onBack}
      onEdit={onEdit}
      editBusy={editBusy}
      onDelete={onDelete}
    />
    {notice}
    <SkillPlaces skill={skill} />
    <div className="skills-cols">
      <section className="agents-card skills-when" aria-label="使用场景"><header><h2>使用场景</h2></header><p>{when}</p></section>
      <section className="agents-card skills-body" aria-label="正文">
        <header><h2>正文</h2></header>
        <FoldedMarkdown text={text} asWritten />
      </section>
      {history}
    </div>
  </section>;
}
