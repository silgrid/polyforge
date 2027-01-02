import { useState } from 'react';
import type { AgentChange, AgentDraft, ShareOrigin, Workspace } from '@polyforge/contract';
import { Button, DraftEditor, ErrorDetail, RemoveButton, useDraftEditing, useDraftWrites } from '@polyforge/ui/kit/components';
import type { DraftEditorHost, DraftSaveOptions } from '@polyforge/ui/kit/components';
import { projectName, projectsIn } from '../../model/session-groups.ts';
import { agentTexts, openingProject } from '../drafts.ts';
import type { DraftField } from '../drafts.ts';
import { readVersions, type ChangeAgent } from '../agents.ts';
import { MenuPopup } from '../MenuPopup.tsx';
import { placeOf, ProjectRows } from '../ProjectRows.tsx';
import { lineProblem, withLine } from './AgentHandover.tsx';
import { useWhole } from './AgentPicks.tsx';
import { AgentSettings, FixedSettings, FixedText } from './AgentSettings.tsx';
import type { AgentSettingsHost } from './AgentSettings.tsx';

const promptLimit = 20_000;
const openingLimit = 2_000;
type Edit = Extract<AgentChange, { action: 'draft-change' }>['change'];

export const draftName = ({ name }: AgentDraft) => name.trim() || '未命名';
export const dropLabel = ({ fresh }: AgentDraft) => fresh ? '删除草稿' : '放弃修改';

export type AgentSaved = { overwrite?: true; version?: string; newVersion?: string };

export function AgentEditor({
  draft, builtin, origin, currentVersion, fixed, workspaces, change, reload, latestDraft, ensureSession, renderSession,
  startTryout, closeTryout, renderTryoutSession, sessionShare, onSessionShare, onSaved, onDrop, onRestart, onBack, ...host
}: DraftEditorHost & AgentSettingsHost & {
  draft: AgentDraft; builtin: boolean; origin?: ShareOrigin; currentVersion?: string; fixed?: string;
  workspaces: Workspace[]; change: ChangeAgent; reload: () => void;
  latestDraft: () => AgentDraft | undefined;
  onSaved: (saved: AgentSaved) => void; onDrop: () => void; onRestart: (writesDone: () => Promise<void>) => void; onBack: () => void;
}) {
  const { id, fresh, problem } = draft;
  const [added, setAdded] = useState<string[]>([]);
  const [adding, setAdding] = useState<HTMLElement>();
  const writes = useDraftWrites(draftName(draft));
  const write = (edit: Edit) => writes.send(() => change({ action: 'draft-change', id, change: edit }));
  const changeLines = useWhole(draft.handover ?? {}, handover => write({ handover }));

  async function writeText(field: DraftField, text: string) {
    if (field === 'prompt' && text.length > promptLimit) writes.fail(new Error(`提示词最多 ${promptLimit} 字，现在 ${text.length} 字。`));
    if (field === 'messages' || field === 'megabytes') {
      const value = text.trim();
      const wrong = lineProblem(field, value);
      if (wrong) writes.fail(new Error(wrong));
      return changeLines(withLine(field, value));
    }
    const project = openingProject(field);
    return write(project === undefined ? { [field]: text } as Edit : { openings: { [project]: text } });
  }
  const editing = useDraftEditing({ draft, texts: agentTexts, writes, writeText });
  const { textOf, flush, field, error, input, longText } = editing;
  const save = async (options?: DraftSaveOptions) => {
    const saved = await change({ action: 'draft-save', id, ...options });
    onSaved({ overwrite: options?.overwrite, version: saved?.version, newVersion: saved?.newVersion });
  };

  const line = (name: 'name' | 'note', label: string, maxLength: number) => (
    <section><h2>{label}</h2>{input(name, label, { placeholder: label, maxLength })}</section>
  );
  const written = [...Object.keys(draft.openings ?? {}).filter(key => !added.includes(key)), ...added];
  const dropOpening = (key: string) => {
    setAdded(added.filter(row => row !== key));
    agentTexts.hold(draft, `openings/${key}`, '');
    void flush();
  };

  const readVersionShared = currentVersion
    ? () => readVersions(id).then(reply => Boolean(reply.versions.find(row => row.version === currentVersion)?.shared?.length))
    : undefined;
  const tryoutSignature = JSON.stringify({
    name: textOf('name'),
    note: textOf('note'),
    prompt: textOf('prompt'),
    opening: textOf('opening'),
    openings: Object.fromEntries(written.map(key => [key, textOf(`openings/${key}`)])),
    models: draft.models ?? [],
    access: draft.access ?? '',
  });
  const tryout = fixed ? undefined : {
    ready: !problem && Boolean(textOf('prompt').trim()),
    signature: tryoutSignature,
  };

  return <DraftEditor
    draft={draft}
    builtin={builtin}
    origin={origin}
    currentVersion={currentVersion}
    readVersionShared={readVersionShared}
    kind="智能体"
    title={fresh ? '新建智能体' : `编辑「${draft.name}」`}
    untouchedLabel={fresh ? '还是空的' : '未修改'}
    dropLabel={dropLabel(draft)}
    editing={editing}
    ready={!problem && Boolean(textOf('name').trim() && textOf('prompt').trim())}
    reload={reload} latestDraft={latestDraft}
    tryout={tryout} workspaces={workspaces} startTryout={startTryout} closeTryout={closeTryout} renderTryoutSession={renderTryoutSession}
    ensureSession={ensureSession} renderSession={renderSession} sessionShare={sessionShare} onSessionShare={onSessionShare}
    onSave={save} onDrop={onDrop} onRestart={onRestart} onBack={onBack}>
    {problem ? <ErrorDetail className="desktop-form-error">{`无法读取设置：${problem}。请让 AI 修复，或放弃此草稿。`}</ErrorDetail> : <>
      {builtin ? <section className="agents-fixed-name">
        <h2>名称</h2>
        <p>{draft.name}</p>
        <small>{fixed ? '全主机只有这一个联络员，不能改名。' : '内置智能体不能改名：其他智能体和技能按此名称派发。'}</small>
      </section> : line('name', '名称', 60)}
      {line('note', '说明', 120)}
      {!fixed && <section className="agents-openings"><h2>开场消息</h2>
        <p className="pf-inline-description">点击「开始会话」后自动发出，立即开始工作。</p>
        <div><span>默认</span>
          <textarea {...field('opening', '默认开场消息')} rows={2} maxLength={openingLimit} placeholder="不写就等你先说" />{error('opening')}</div>
        {written.map(key => {
          const name = projectName(key);
          const label = `${name} 的开场消息`;
          return <div key={key}><span>{name}<small>{placeOf(workspaces, key)}</small></span>
            <textarea {...field(`openings/${key}`, label)} rows={2} maxLength={openingLimit} autoFocus={added.includes(key)} />
            <RemoveButton label={`移除 ${label}`} onClick={() => dropOpening(key)} />
            {error(`openings/${key}`)}</div>;
        })}
        <Button kind="plain" size="small" aria-haspopup="menu" onClick={event => setAdding(event.currentTarget)}>＋ 给一个项目单独写</Button>
      </section>}
      {adding && <MenuPopup anchor={adding} label="给哪个项目写？" onClose={() => setAdding(undefined)}>
        <ProjectRows workspaces={workspaces.filter(item => !item.disabled && projectsIn(item).length)}
          row={(_cwd, key) => written.includes(key!) ? { note: '已写过' } : {
            run: () => {
              setAdding(undefined);
              setAdded([...added, key!]);
            },
          }} />
        <hr /><p>未看到的项目，请先在「设置 › 工作空间」中绑定</p>
      </MenuPopup>}
    </>}
    <section><h2>提示词</h2>
      {longText('prompt', '提示词', '在左侧告诉 AI 你想让它做什么，生成的提示词会显示在这里。\n也可以直接在此编辑。')}
    </section>
    {fixed && <FixedText text={fixed} />}
    {!problem && (fixed ? <FixedSettings {...host} agent={draft} onPicks={picks => write({ picks })} />
      : <AgentSettings {...host} agent={draft} onPicks={picks => write({ picks })} onLines={changeLines}
        onCall={async callable => { await write({ callable }); }}
        onShare={async shared => { await write({ public: shared }); }}
        onDuty={async onDuty => { await write({ onDuty }); }}
        input={(name, label, placeholder) => input(name, label, { placeholder, inputMode: 'numeric' })} />)}
  </DraftEditor>;
}
