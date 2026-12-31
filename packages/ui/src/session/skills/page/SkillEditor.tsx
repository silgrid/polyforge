import type { Skill, SkillDraft } from '@polyforge/contract';
import { DraftEditor } from '../../versions/DraftEditor.tsx';
import type { DraftEditorHost } from '../../versions/DraftEditor.tsx';
import { useDraftEditing, useDraftWrites } from '../../versions/draft-editing.tsx';
import { skillTexts } from '../skills.ts';
import type { ChangeSkill } from '../skills.ts';

export function SkillEditor({ skill, draft, change, reload, onSaved, onDrop, onRestart, onBack, ...session }: DraftEditorHost & {
  skill: Skill; draft: SkillDraft; change: ChangeSkill; reload: () => void; onSaved: (newVersion?: string) => void;
  onDrop: () => void; onRestart: (writesDone: () => Promise<void>) => void; onBack: () => void;
}) {
  const { id, name, when } = skill;
  const writes = useDraftWrites(name);
  const writeText = (_field: 'text', text: string) => writes.send(() => change({ action: 'draft-change', id, text }));
  const editing = useDraftEditing({ draft, texts: skillTexts, writes, writeText });
  const save = async (anyway?: true) => {
    const saved = await change({ action: 'draft-save', id, anyway });
    onSaved(saved?.newVersion);
  };

  return <DraftEditor {...session} draft={draft} kind="技能" title={`编辑「${name}」`} untouchedLabel="还没改动" dropLabel="放弃修改"
    editing={editing} ready={Boolean(editing.textOf('text').trim())} reload={reload}
    onSave={save} onDrop={onDrop} onRestart={onRestart} onBack={onBack}>
    <section className="agents-fixed-name">
      <h2>名字和什么时候用</h2>
      <p>{name}（<code>{id}</code>）</p>
      <p>{when}</p>
      <small>这两项不能改，一直跟官方：AI 靠它们找到这个技能。</small>
    </section>
    <section className="skills-text"><h2>正文</h2>{editing.longText('text', '正文')}</section>
  </DraftEditor>;
}
