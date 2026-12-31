import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { DraftSave, Session, ShareOrigin } from '@polyforge/contract';
import { shareOverwriteNote } from '@polyforge/ui/kit/browser';
import { BackIcon, Button, ErrorDetail, SaveMenu, SplitEditor, useAction } from '@polyforge/ui/kit/components';
import type { SaveChoice } from '@polyforge/ui/kit/components';
import type { DraftEditing } from './draft-editing.tsx';
import { versionName } from './VersionHistory.tsx';

export type DraftSessionPane = (session: Session, wiring: {
  onBusy: (busy: boolean) => void; onChanged: () => void; onBeforeSend: () => Promise<string | undefined>; reopen: () => Promise<void>;
}) => ReactNode;
export type DraftEditorHost = {
  ensureSession: (draft: string) => Promise<Session>; renderSession: DraftSessionPane;
  sessionShare?: number; onSessionShare: (share: number) => void;
};
export type DraftSaveOptions = { overwrite?: true; anyway?: true };
type DraftShape = { id: string; fresh?: true; untouched?: true; moved?: true; save?: DraftSave };
type DraftEditorProps = DraftEditorHost & {
  draft: DraftShape; builtin: boolean; origin?: ShareOrigin; currentVersion?: string; readVersionShared?: () => Promise<boolean>;
  kind: string; title: string; untouchedLabel: string; dropLabel: string;
  editing: DraftEditing; ready: boolean; children: ReactNode; reload: () => void;
  latestDraft: () => Pick<DraftShape, 'moved' | 'save'> | undefined;
  onSave: (options?: DraftSaveOptions) => Promise<void>; onDrop: () => void; onRestart: (writesDone: () => Promise<void>) => void; onBack: () => void;
};

export function DraftEditor({ draft, builtin, origin, currentVersion, readVersionShared, kind, title, untouchedLabel, dropLabel, editing, ready, children, reload, latestDraft,
  ensureSession, renderSession, sessionShare, onSessionShare, onSave, onDrop, onRestart, onBack }: DraftEditorProps) {
  const { id, fresh, moved } = draft;
  const { unsaved, flush, writesDone } = editing;
  const untouched = draft.untouched && !unsaved;
  const [session, setSession] = useState<{ row?: Session; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const saving = useAction();
  const unready = busy || !ready;

  const openSession = () => ensureSession(id).then(row => setSession({ row }), error => setSession({ error: errorText(error) }));
  useEffect(() => { void openSession(); }, [id]);
  useEffect(() => { if (busy) void flush(); else reload(); }, [busy]);

  const kindInfo = { builtin, origin };
  async function choiceOf(save?: DraftSave): Promise<SaveChoice | undefined> {
    if (!save) return undefined;
    const currentShared = !save.overwrite && currentVersion && readVersionShared
      ? await readVersionShared().catch(() => false)
      : false;
    const note = !save.overwrite
      ? shareOverwriteNote({ builtin, origin, hasCurrent: Boolean(currentVersion), currentShared })
      : undefined;
    return {
      next: versionName(kindInfo, save.next),
      ...(save.overwrite && { overwrite: versionName(kindInfo, save.overwrite) }),
      ...(note && { note }),
    };
  }

  const save = (options?: DraftSaveOptions) => void saving.run(async () => {
    if (!await flush()) return;
    try { await onSave(options); }
    catch (error) {
      reload();
      throw error;
    }
  }, { key: options?.anyway && 'anyway' });

  async function openSave(): Promise<SaveChoice | undefined> {
    if (fresh || (!draft.save && !unsaved)) {
      save();
      return undefined;
    }
    if (unsaved) {
      const ok = await saving.run(flush);
      if (!ok) return undefined;
      const latest = latestDraft();
      if (latest?.moved) return undefined;
      if (!latest?.save) {
        save();
        return undefined;
      }
      return choiceOf(latest.save);
    }
    return choiceOf(draft.save);
  }

  const onBeforeSend = async () => await flush() ? undefined : `${kind}内容还没存上，没有发送。`;
  const state = busy ? 'AI 正在回复 · 回复完才能改' : untouched ? untouchedLabel : '没保存';
  const dropdown = Boolean(!fresh && !moved && (draft.save || unsaved));

  return <section className="agents-editor" aria-label={`${kind}编辑页`}>
    <header className="agents-detail-head">
      <Button kind="plain" className="agents-editor-back" data-back-action="" icon={<BackIcon />} onClick={onBack}>返回列表</Button>
      <h1>{title}</h1>
      <span className="pf-tag" role="status" data-tone={busy || untouched ? undefined : 'blue'}>{state}</span>
      <div className="agents-actions">
        <SaveMenu dropdown={dropdown} busy={saving.busy} disabled={unready || moved}
          onOpen={openSave} onChoose={overwrite => save(overwrite ? { overwrite: true } : undefined)} />
        <Button kind="danger-outline" disabled={busy} onClick={onDrop}>{dropLabel}</Button>
      </div>
    </header>
    {saving.error && (!moved || saving.failed === 'anyway') && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    {moved && <section className="pf-notice" aria-label="在用的内容换过了">
      <span role="status">开始编辑以后，在用的内容换过了。</span>
      <div>
        <Button size="small" disabled={busy || saving.busy} onClick={() => onRestart(writesDone)}>重新编辑</Button>
        <Button size="small" busy={saving.busy} disabled={unready} onClick={() => save({ anyway: true })}>存成新版本</Button>
      </div>
    </section>}
    <SplitEditor share={sessionShare} onShare={onSessionShare} tabs={{ label: '看哪边', session: '和 AI 聊', main: `${kind}内容`, leaveMain: flush }}
      session={<aside aria-label={`编辑${kind}的会话`}>
        {session.row ? renderSession(session.row, { onBusy: setBusy, onChanged: reload, onBeforeSend, reopen: openSession })
          : session.error ? <ErrorDetail className="desktop-form-error">{session.error}</ErrorDetail>
          : <p className="agents-empty" role="status">正在打开会话…</p>}
      </aside>}
      main={<article className="agents-detail pf-inline-scope" aria-label={`${kind}内容`} inert={busy || saving.busy}>{children}</article>} />
  </section>;
}
