import { useEffect, useRef, useState } from 'react';
import type { InputHTMLAttributes, ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { AgentChange, AgentDraft, Session, Workspace } from '@polyforge/contract';
import { BackIcon, Button, ErrorDetail, RemoveButton, SplitEditor, toast, useAction, useClosed } from '@polyforge/ui/kit/components';
import { holdText, openingProject, takeTextBack, useDraftText, writeHeld } from '../drafts.ts';
import type { ChangeAgent } from '../agents.ts';
import type { DraftField } from '../drafts.ts';
import { MenuPopup } from '../MenuPopup.tsx';
import { projectName, projectsIn } from '../../model/session-groups.ts';
import { placeOf, ProjectRows } from '../ProjectRows.tsx';
import { lineProblem, withLine } from './AgentHandover.tsx';
import { useWhole } from './AgentPicks.tsx';
import { AgentSettings, FixedSettings, FixedText } from './AgentSettings.tsx';
import type { AgentSettingsHost } from './AgentSettings.tsx';

const promptLimit = 20_000;
const promptRest = 500;
const openingLimit = 2_000;
const unwritten = (error: unknown) => `没存上：${errorText(error)}`;
type Edit = Extract<AgentChange, { action: 'draft-change' }>['change'];

export type AgentSessionPane = (session: Session, wiring: {
  onBusy: (busy: boolean) => void; onChanged: () => void; onBeforeSend: () => Promise<string | undefined>;
}) => ReactNode;
export type AgentEditorProps = {
  ensureSession: (draft: string) => Promise<Session>; renderSession: AgentSessionPane;
  sessionShare?: number; onSessionShare: (share: number) => void;
};

export const draftName = ({ name }: AgentDraft) => name.trim() || '未命名';
export const dropLabel = ({ fresh }: AgentDraft) => fresh ? '丢弃' : '放弃修改';

export function AgentEditor({ draft, builtin, fixed, workspaces, change, reload, ensureSession, renderSession,
  sessionShare, onSessionShare, onSaved, onDrop, onRestart, onBack, ...host }: AgentEditorProps & AgentSettingsHost & {
  draft: AgentDraft; builtin: boolean; fixed?: string; workspaces: Workspace[]; change: ChangeAgent; reload: () => void;
  onSaved: (newVersion?: string) => void; onDrop: () => void; onRestart: (writesDone: () => Promise<void>) => void; onBack: () => void;
}) {
  const { id, fresh, problem, moved } = draft;
  const { textOf, unsaved } = useDraftText(draft);
  const [session, setSession] = useState<{ row?: Session; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ field: DraftField; text: string }>();
  const [added, setAdded] = useState<string[]>([]);
  const [adding, setAdding] = useState<HTMLElement>();
  const saving = useAction();
  const closed = useClosed();
  const latest = useRef(draft);
  latest.current = draft;
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const flushing = useRef<Promise<boolean>>(undefined);
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);

  function fail(error: unknown): never {
    if (closed.current) toast(`「${draftName(latest.current)}」${unwritten(error)}`, { tone: 'error' });
    throw error;
  }
  function write(edit: Edit) {
    const sent = last.current.then(() => change({ action: 'draft-change', id, change: edit })).catch(fail);
    last.current = sent.catch(() => undefined);
    return sent;
  }
  const changeLines = useWhole(draft.handover ?? {}, handover => write({ handover }));
  const flush = () => flushing.current ??= writeAll().finally(() => { flushing.current = undefined; });
  async function writeAll() {
    clearTimeout(rest.current);
    let field: DraftField = 'prompt';
    try {
      await writeHeld(id, (next, text) => {
        field = next;
        if (next === 'prompt' && text.length > promptLimit) fail(new Error(`提示词最多 ${promptLimit} 字，现在 ${text.length} 字。`));
        if (next === 'messages' || next === 'megabytes') {
          const value = text.trim(), wrong = lineProblem(next, value);
          return wrong ? fail(new Error(wrong)) : changeLines(withLine(next, value));
        }
        const project = openingProject(next);
        return write(project === undefined ? { [next]: text } as Edit : { openings: { [project]: text } });
      });
      await last.current;
      setFailed(undefined);
      return true;
    } catch (error) {
      setFailed({ field, text: unwritten(error) });
      return false;
    }
  }
  async function writesDone() {
    await flushing.current;
    await last.current;
  }

  useEffect(() => { ensureSession(id).then(row => setSession({ row }), error => setSession({ error: errorText(error) })); }, [id]);
  useEffect(() => { if (busy) void flush(); else reload(); }, [busy]);
  useEffect(() => () => { void flush(); }, []);

  const save = (anyway?: true) => void saving.run(async () => {
    if (!await flush()) return;
    try { onSaved((await change({ action: 'draft-save', id, anyway }))?.newVersion); }
    catch (error) {
      reload();
      throw error;
    }
  }, { key: anyway && 'anyway' });
  const unready = busy || Boolean(problem) || !textOf('name').trim() || !textOf('prompt').trim();
  const field = (name: DraftField, label: string) => ({
    className: 'pf-inline-input', 'aria-label': label, spellCheck: false, value: textOf(name), onBlur: () => void flush(),
    onChange: (event: { target: { value: string } }) => holdText(draft, name, event.target.value),
  });
  const error = (name: DraftField) => unsaved && failed?.field === name && <ErrorDetail className="desktop-form-error">{failed.text}</ErrorDetail>;
  const input = (name: DraftField, label: string, more: InputHTMLAttributes<HTMLInputElement>) => <>
    <input {...field(name, label)} {...more} autoComplete="off" onKeyDown={({ key, keyCode, nativeEvent }) => {
      if (nativeEvent.isComposing || keyCode === 229) return;
      if (key === 'Enter') void flush();
      if (key === 'Escape') takeTextBack(id, name);
    }} />
    {error(name)}
  </>;
  const line = (name: 'name' | 'note', label: string, maxLength: number) => <section><h2>{label}</h2>{input(name, label, { placeholder: label, maxLength })}</section>;
  const prompt = field('prompt', '提示词');
  const written = [...Object.keys(draft.openings ?? {}).filter(key => !added.includes(key)), ...added];
  const dropOpening = (key: string) => {
    setAdded(added.filter(row => row !== key));
    holdText(draft, `openings/${key}`, '');
    void flush();
  };

  return <section className="agents-editor" aria-label="智能体编辑页">
    <header className="agents-detail-head">
      <Button kind="plain" className="agents-editor-back" data-back-action="" icon={<BackIcon />} onClick={onBack}>返回列表</Button>
      <h1>{fresh ? '新建智能体' : `编辑「${draft.name}」`}</h1>
      <span className="pf-tag" role="status" data-tone={busy || draft.untouched ? undefined : 'blue'}>{busy ? 'AI 正在回复 · 回复完才能改'
        : !draft.untouched ? '没保存' : fresh ? '还是空的' : '还没改动'}</span>
      <div className="agents-actions">
        <Button kind="primary" busy={saving.busy} disabled={unready || moved} onClick={() => save()}>保存</Button>
        <Button kind="danger-outline" disabled={busy} onClick={onDrop}>{dropLabel(draft)}</Button>
      </div>
    </header>
    {saving.error && (!moved || saving.failed === 'anyway') && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    {moved && <section className="agents-notice" aria-label="在用的内容换过了">
      <span role="status">开始编辑以后，在用的内容换过了。</span>
      <div>
        <Button size="small" disabled={busy || saving.busy} onClick={() => onRestart(writesDone)}>重新编辑</Button>
        <Button size="small" busy={saving.busy} disabled={unready} onClick={() => save(true)}>仍然保存</Button>
      </div>
    </section>}
    <SplitEditor share={sessionShare} onShare={onSessionShare} tabs={{ label: '看哪边', session: '和 AI 聊', main: '智能体内容', leaveMain: flush }}
      session={<aside aria-label="编辑智能体的会话">
        {session.row ? renderSession(session.row, { onBusy: setBusy, onChanged: reload,
          onBeforeSend: async () => await flush() ? undefined : '智能体内容还没存上，没有发送。' })
          : session.error ? <ErrorDetail className="desktop-form-error">{session.error}</ErrorDetail>
          : <p className="agents-empty" role="status">正在打开会话…</p>}
      </aside>}
      main={<article className="agents-detail pf-inline-scope" aria-label="智能体内容" inert={busy || saving.busy}>
        {problem ? <ErrorDetail className="desktop-form-error">{`设置读不出来：${problem}。让 AI 改好，或者放弃这份草稿。`}</ErrorDetail>
          : <>{builtin ? <section className="agents-fixed-name"><h2>名字</h2><p>{draft.name}</p><small>{fixed ? '全主机只有这一个联络员，不能改名。' : '内置的不能改名：别的智能体和技能按这个名字派它。'}</small></section>
            : line('name', '名字', 60)}{line('note', '一句说明', 120)}
            {!fixed && <section className="agents-openings"><h2>开场消息</h2>
              <p className="pf-inline-description">点「开始会话」就替你发出去，它马上开工。</p>
              <div><span>默认</span>
                <textarea {...field('opening', '默认开场消息')} rows={2} maxLength={openingLimit} placeholder="不写就等你先说" />{error('opening')}</div>
              {written.map(key => {
                const name = projectName(key), label = `${name} 的开场消息`;
                return <div key={key}><span>{name}<small>{placeOf(workspaces, key)}</small></span>
                  <textarea {...field(`openings/${key}`, label)} rows={2} maxLength={openingLimit} autoFocus={added.includes(key)} />
                  <RemoveButton label={`去掉 ${label}`} onClick={() => dropOpening(key)} />
                  {error(`openings/${key}`)}</div>;
              })}
              <Button kind="plain" size="small" aria-haspopup="menu" onClick={event => setAdding(event.currentTarget)}>＋ 给一个项目单独写</Button>
            </section>}
            {adding && <MenuPopup anchor={adding} label="给哪个项目写？" onClose={() => setAdding(undefined)}>
              <ProjectRows workspaces={workspaces.filter(item => !item.disabled && projectsIn(item).length)}
                row={(_cwd, key) => written.includes(key!) ? { note: '已写过' } : { run: () => { setAdding(undefined); setAdded([...added, key!]); } }} />
              <hr /><p>没看到的项目，先在「设置 › 工作空间」里绑上</p>
            </MenuPopup>}</>}
        <section><h2>提示词</h2>
          <textarea {...prompt} className="pf-inline-input agents-prompt"
            placeholder={'在左边告诉 AI 你想让它做什么，它写好的提示词会出现在这里。\n也可以直接在这里自己写。'}
            onChange={event => {
              prompt.onChange(event);
              clearTimeout(rest.current);
              rest.current = setTimeout(() => void flush(), promptRest);
            }} />
          {error('prompt')}
        </section>
        {fixed && <FixedText text={fixed} />}
        {!problem && (fixed ? <FixedSettings {...host} agent={draft} onPicks={picks => write({ picks })} />
          : <AgentSettings {...host} agent={draft} onPicks={picks => write({ picks })} onLines={changeLines}
          onCall={async callable => { await write({ callable }); }} onShare={async shared => { await write({ public: shared }); }} onDuty={async onDuty => { await write({ onDuty }); }}
          input={(name, label, placeholder) => input(name, label, { placeholder, inputMode: 'numeric' })} />)}
      </article>} />
  </section>;
}
