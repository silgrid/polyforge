import type { Skill, SkillDraft } from '@polyforge/contract';
import { DraftEditor, ErrorDetail, useDraftEditing, useDraftWrites } from '@polyforge/ui/kit/components';
import type { DraftEditorHost, DraftSaveOptions } from '@polyforge/ui/kit/components';
import { readVersions, skillTexts } from '../skills.ts';
import type { ChangeSkill, SkillDraftField } from '../skills.ts';

export type SkillSaved = { id?: string; overwrite?: true; version?: string; newVersion?: string };

export const skillDraftName = (draft: SkillDraft, skills: readonly Skill[]) =>
  skills.find(row => row.id === draft.id)?.name || draft.name?.trim() || '未命名';
export const skillDropLabel = ({ fresh }: SkillDraft) => fresh ? '删除草稿' : '放弃修改';

export function SkillEditor({
  skill, draft, change, reload, latestDraft, onSaved, onDrop, onRestart, onBack, ...session
}: DraftEditorHost & {
  skill?: Skill; draft: SkillDraft; change: ChangeSkill; reload: () => void;
  latestDraft: () => SkillDraft | undefined;
  onSaved: (saved: SkillSaved) => void; onDrop: () => void; onRestart: (writesDone: () => Promise<void>) => void; onBack: () => void;
}) {
  const { id, fresh, problem } = draft;
  const builtin = skill?.builtin ?? false;
  const titleName = skill?.name ?? (draft.name?.trim() || '未命名');
  const writes = useDraftWrites(titleName);
  const writeText = (field: SkillDraftField, value: string) => writes.send(() => change({ action: 'draft-change', id, [field]: value }));
  const editing = useDraftEditing({ draft, texts: skillTexts, writes, writeText });
  const { textOf, input, longText } = editing;

  const save = async (options?: DraftSaveOptions) => {
    const saved = await change({ action: 'draft-save', id, ...options });
    onSaved({ id: saved?.saved, overwrite: options?.overwrite, version: saved?.version, newVersion: saved?.newVersion });
  };

  const ready = !problem && (builtin
    ? Boolean(textOf('text').trim())
    : Boolean(textOf('name').trim() && (!fresh || textOf('slug').trim()) && textOf('when').trim() && textOf('text').trim()));

  const readVersionShared = skill?.version
    ? () => readVersions(id).then(reply => Boolean(reply.versions.find(row => row.version === skill.version)?.shared?.length))
    : undefined;
  const tryoutSignature = JSON.stringify(builtin
    ? { text: textOf('text') }
    : { name: textOf('name'), slug: fresh ? textOf('slug') : id, when: textOf('when'), text: textOf('text') });
  const tryout = {
    ready: !problem && Boolean(textOf('text').trim()),
    chooseHarness: true,
    signature: tryoutSignature,
  };

  return <DraftEditor {...session} draft={draft} builtin={builtin} origin={skill?.origin}
    currentVersion={skill?.version} readVersionShared={readVersionShared} kind="技能"
    title={fresh ? '新建技能' : `编辑「${titleName}」`}
    untouchedLabel={fresh ? '还是空的' : '未修改'}
    dropLabel={skillDropLabel(draft)}
    tryout={tryout}
    editing={editing} ready={ready} reload={reload} latestDraft={latestDraft}
    onSave={save} onDrop={onDrop} onRestart={onRestart} onBack={onBack}>
    {problem ? <ErrorDetail className="desktop-form-error">{`无法读取设置：${problem}。请让 AI 修复，或放弃此草稿。`}</ErrorDetail>
      : builtin && skill ? <section className="agents-fixed-name">
        <h2>名称和使用场景</h2>
        <p>{skill.name}（<code>{skill.id}</code>）</p>
        <p>{skill.when}</p>
        <small>这两项不可修改，始终跟随官方：AI 依靠它们识别此技能。</small>
      </section>
      : <>
        <section><h2>名称</h2>{input('name', '名称', { placeholder: '比如：接口变更核对', maxLength: 60 })}</section>
        {fresh ? <section>
          <h2>调用名</h2>
          {input('slug', '调用名', { placeholder: '小写字母、数字、连字符，比如 api-check', maxLength: 64 })}
          <small className="agents-note">保存后不可修改；AI 和技能目录都按它识别。</small>
        </section> : <section className="agents-fixed-name">
          <h2>调用名</h2>
          <p><code>{id}</code></p>
          <small>保存后不可修改。</small>
        </section>}
        <section>
          <h2>使用场景</h2>
          {longText('when', '使用场景', '遇到什么情况时，AI 应按此技能执行', {
            className: 'pf-inline-input skills-when-input', rows: 2, maxLength: 1024,
          })}
        </section>
      </>}
    <section className="skills-text">
      <h2>正文</h2>
      {longText('text', '正文', fresh ? '按步骤写清如何执行、交付什么' : undefined)}
    </section>
  </DraftEditor>;
}
