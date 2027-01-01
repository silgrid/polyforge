import type { ReactNode } from 'react';
import { errorText, hasNews, onlineMark } from '@polyforge/contract';
import type { Skill, SkillText } from '@polyforge/contract';
import { isCustom, shareAuthor } from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, toast, useClosed } from '@polyforge/ui/kit/components';
import { FoldedMarkdown } from '../../../kit/FoldedMarkdown.tsx';
import { ChoiceError, OfficialUpdate, ShareUpdate, useVersions, VersionDialog, VersionHistory, versionName } from '../../versions/VersionHistory.tsx';
import type { VersionAnswer, VersionParts } from '../../versions/VersionHistory.tsx';
import { readVersions } from '../skills.ts';
import type { ChangeSkill } from '../skills.ts';
import { SkillFace } from './SkillFace.tsx';
import { SkillPlaces } from './SkillPlaces.tsx';

const partTitles: Record<string, string> = { name: '名字', when: '什么时候用', text: '正文' };
const parts: VersionParts<SkillText> = {
  list: ({ name, when, text }) => [
    ...(name ? [{ part: 'name', text: name }] : []),
    ...(when ? [{ part: 'when', text: when }] : []),
    { part: 'text', text },
  ],
  title: part => partTitles[part] ?? part,
};
type DetailProps = { skill: Skill; shares?: SharesState; change: ChangeSkill; onReload?: () => void; opening: boolean; onEdit: () => void; onDelete: () => void; onBack: () => void };

export const SkillDetail = (props: DetailProps) => props.skill.fixed
  ? <SkillSheet skill={props.skill} shares={props.shares} onBack={props.onBack} notice={<p className="skills-note">{props.skill.fixed}</p>} />
  : <OwnVersions {...props} />;

function OwnVersions({ skill, shares, change, onReload, opening, onEdit, onDelete, onBack }: DetailProps) {
  const closed = useClosed();
  const send = async (input: VersionAnswer) => {
    try { await change(input); }
    catch (error) {
      if (closed.current) toast(`「${skill.name}」没存上：${errorText(error)}`, { tone: 'error' });
      throw error;
    }
  };
  const versions = useVersions(skill, readVersions, send);
  const shareNews = hasNews('skill', skill.origin, shares?.rows ?? [], skill.shared);
  const currentShared = versions.history?.versions.find(row => row.version === skill.version)?.shared;
  const published = onlineMark('skill', currentShared, skill.id, shares?.rows ?? []).length > 0;
  const notice = <>
    {skill.news && <OfficialUpdate versions={versions} />}
    {shareNews && shares && <ShareUpdate subject={skill} news={shareNews} shares={shares} versions={versions} onChanged={() => onReload?.()} />}
    {!versions.viewed && <ChoiceError versions={versions} />}
  </>;

  return <>
    <SkillSheet skill={skill} shares={shares} published={published} onBack={onBack} notice={notice}
      actions={<>
        <Button kind="primary" busy={opening} onClick={onEdit}>编辑</Button>
        {!skill.builtin && <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
      </>}
      history={<VersionHistory subject={skill} versions={versions} shares={shares} onShareChanged={onReload}
        note="以后新开的会话用当前版本。开着的会话，已经读进去的不变。" />} />
    <VersionDialog subject={skill} versions={versions} parts={parts} shareNews={shareNews} shares={shares} onShareChanged={onReload} />
  </>;
}

function SkillSheet({ skill, shares, published, notice, actions, history, onBack }: {
  skill: Skill; shares?: SharesState; published?: boolean; notice: ReactNode; actions?: ReactNode; history?: ReactNode; onBack: () => void;
}) {
  const { id, builtin, name, note, when, text, version, origin } = skill;
  const author = origin ? shareAuthor(origin, shares) : undefined;
  const showHub = Boolean(origin && (shares?.hubs.length ?? 0) > 1);
  return <section className="agents-detail" aria-label="技能详情">
    <header className="agents-detail-head">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />
      <SkillFace name={name} own={isCustom(skill)} />
      <div className="agents-who">
        <div className="agents-row-name">
          <h1>{name}</h1>
          {origin && <span className="pf-tag">来自 AIHub · {author}</span>}
          <span className="pf-tag" data-tone={version && 'blue'}>{versionName(skill, version)}</span>
          {published && <span className="pf-tag" data-tone="green">已公开</span>}
        </div>
        <p className="agents-note">{showHub ? `${origin!.hub} · ` : ''}<code>{id}</code>{note && ` · ${note}`}</p>
      </div>
      {actions && <div className="agents-actions">{actions}</div>}
    </header>
    {notice}
    <SkillPlaces skill={skill} />
    <div className="skills-cols">
      <section className="agents-card skills-when" aria-label="什么时候用"><header><h2>什么时候用</h2></header><p>{when}</p></section>
      <section className="agents-card skills-body" aria-label="正文"><header><h2>正文</h2></header><FoldedMarkdown text={text} asWritten /></section>
      {history}
    </div>
  </section>;
}
