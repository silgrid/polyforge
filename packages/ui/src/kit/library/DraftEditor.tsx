import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { DraftSave, Session, ShareOrigin } from '@polyforge/contract';
import { SaveMenu } from '../SaveMenu.tsx';
import type { SaveChoice } from '../SaveMenu.tsx';
import { shareOverwriteNote } from '../shares/shares.ts';
import { SplitEditor } from '../SplitEditor.tsx';
import { BackIcon } from '../ui/icons.tsx';
import { Button, ErrorDetail, useAction } from '../ui/index.ts';
import { TryoutPane, TryoutPlaceMenu, useDraftTryout } from './DraftTryout.tsx';
import type { DraftTryoutConfig, DraftTryoutHost } from './DraftTryout.tsx';
import type { DraftEditing } from './draft-editing.tsx';
import { versionName } from './VersionHistory.tsx';
import './library.css';

export type { DraftTryoutConfig, DraftTryoutHost, TryoutHarnessOption, TryoutSession, TryoutTarget } from './DraftTryout.tsx';

export type DraftSessionWiring = {
  onBusy: (busy: boolean) => void;
  onChanged: () => void;
  onBeforeSend: () => Promise<string | undefined>;
  reopen: () => Promise<void>;
  statusTick?: number;
};

export type DraftSessionPane = (session: Session, wiring: DraftSessionWiring) => ReactNode;

export type DraftEditorHost = DraftTryoutHost & {
  ensureSession?: (draft: string) => Promise<Session>;
  renderSession?: DraftSessionPane;
  sessionShare?: number;
  onSessionShare?: (share: number) => void;
};

export type DraftSaveOptions = { overwrite?: true; anyway?: true };
export type DraftSaveDecision = SaveChoice | 'direct' | 'stop' | undefined;

type DraftShape = {
  id: string;
  fresh?: true;
  untouched?: true;
  moved?: true;
  save?: DraftSave;
};

export type DraftEditorProps = DraftEditorHost & {
  draft: DraftShape;
  builtin: boolean;
  origin?: ShareOrigin;
  currentVersion?: string;
  readVersionShared?: () => Promise<boolean>;
  kind: string;
  title: string;
  untouchedLabel: string;
  dropLabel: string;
  editing: DraftEditing;
  ready: boolean;
  locked?: boolean;
  saveDropdown?: boolean;
  saveChoice?: () => Promise<DraftSaveDecision>;
  saveDescribedBy?: string;
  actions?: ReactNode;
  tryout?: DraftTryoutConfig;
  banner?: ReactNode;
  statusTick?: number;
  mobileTabs?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSession?: (session: Session | undefined) => void;
  children: ReactNode;
  reload: () => void;
  latestDraft?: () => Pick<DraftShape, 'moved' | 'save'> | undefined;
  onSave: (options?: DraftSaveOptions) => Promise<void>;
  onDrop: () => void;
  onRestart: (writesDone: () => Promise<void>) => void;
  onBack?: () => void;
};

export function DraftEditor({
  draft,
  builtin,
  origin,
  currentVersion,
  readVersionShared,
  kind,
  title,
  untouchedLabel,
  dropLabel,
  editing,
  ready,
  locked,
  saveDropdown,
  saveChoice,
  saveDescribedBy,
  actions,
  tryout: tryoutConfig,
  banner,
  statusTick,
  mobileTabs = true,
  onBusyChange,
  onSession,
  children,
  reload,
  latestDraft,
  ensureSession,
  renderSession,
  workspaces = [],
  tryoutHarnesses,
  startTryout,
  closeTryout,
  renderTryoutSession,
  sessionShare,
  onSessionShare,
  onSave,
  onDrop,
  onRestart,
  onBack,
}: DraftEditorProps) {
  const { id, fresh, moved } = draft;
  const { unsaved, flush, writesDone } = editing;
  const untouched = draft.untouched && !unsaved;
  const [session, setSession] = useState<{ row?: Session; error?: string }>({});
  const [busy, setBusy] = useState(false);
  const [side, setSide] = useState<'session' | 'main'>('session');
  const saving = useAction();
  const tryout = useDraftTryout({
    id,
    config: tryoutConfig,
    flush,
    startTryout,
    closeTryout,
    tryoutHarnesses,
    onOpened: () => setSide('session'),
  });
  const allLocked = busy || saving.busy || Boolean(locked);
  const unready = busy || Boolean(locked) || !ready;
  const ensureRef = useRef(ensureSession);
  ensureRef.current = ensureSession;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const handleBusy = useCallback((next: boolean) => {
    setBusy(next);
    onBusyChangeRef.current?.(next);
  }, []);

  const openSession = () => {
    const ensure = ensureRef.current;
    if (!ensure) {
      setSession({ error: `${kind}会话不可用。` });
      return Promise.resolve();
    }
    return ensure(id).then(
      row => setSession({ row }),
      error => setSession({ error: errorText(error) }),
    );
  };
  useEffect(() => {
    void openSession();
  }, [id]);
  useEffect(() => {
    onSession?.(session.row);
  }, [session.row]);
  useEffect(() => {
    if (busy) void flush();
    else reload();
  }, [busy]);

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
    try {
      await onSave(options);
    } catch (error) {
      reload();
      throw error;
    }
  }, { key: options?.anyway && 'anyway' });

  async function openSave(): Promise<SaveChoice | undefined> {
    if (saveChoice) {
      const decision = await saving.run(async () => {
        if (!await flush()) return 'stop' as const;
        return await saveChoice();
      });
      if (decision === 'direct') {
        save();
        return undefined;
      }
      if (!decision || decision === 'stop') return undefined;
      return decision;
    }
    if (fresh || (!draft.save && !unsaved)) {
      save();
      return undefined;
    }
    if (unsaved) {
      const ok = await saving.run(flush);
      if (!ok) return undefined;
      const latest = latestDraft?.();
      if (latest?.moved) return undefined;
      if (!latest?.save) {
        save();
        return undefined;
      }
      return choiceOf(latest.save);
    }
    return choiceOf(draft.save);
  }

  const onBeforeSend = async () => await flush() ? undefined : `${kind}内容保存失败，未发送。`;
  const state = busy ? 'AI 正在回复 · 回复后可编辑' : untouched ? untouchedLabel : '未保存';
  const dropdown = saveDropdown ?? Boolean(!fresh && !moved && (draft.save || unsaved));
  const tabs = mobileTabs ? { label: '切换视图', session: tryout.state ? '试用' : '和 AI 聊', main: `${kind}内容`, leaveMain: flush } : undefined;
  const handleBack = () => {
    void tryout.close();
    onBack?.();
  };

  return <section className="agents-editor" aria-label={`${kind}编辑页`}>
    <header className="agents-detail-head">
      {onBack && (
        <Button kind="plain" className="agents-editor-back" data-back-action="" icon={<BackIcon />} onClick={handleBack}>
          返回列表
        </Button>
      )}
      <h1>{title}</h1>
      <span className="pf-tag" role="status" data-tone={busy || untouched ? undefined : 'blue'}>{state}</span>
      <div className="agents-actions">
        {actions}
        {tryoutConfig && startTryout && (
          <Button aria-haspopup="menu" disabled={allLocked || !tryoutConfig.ready}
            onClick={event => tryout.setAnchor(event.currentTarget)}>试用</Button>
        )}
        <SaveMenu dropdown={dropdown} busy={saving.busy} disabled={unready || moved} aria-describedby={saveDescribedBy}
          onOpen={openSave} onChoose={overwrite => save(overwrite ? { overwrite: true } : undefined)} />
        <Button kind="danger-outline" disabled={allLocked} onClick={onDrop}>{dropLabel}</Button>
      </div>
    </header>
    {tryout.anchor && <TryoutPlaceMenu anchor={tryout.anchor} workspaces={workspaces}
      onPick={target => void tryout.open(target)} onClose={() => tryout.setAnchor(undefined)} />}
    {saving.error && (!moved || saving.failed === 'anyway') && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    {banner}
    {moved && <section className="pf-notice" aria-label="当前使用的版本已更新">
      <span role="status">开始编辑后，当前使用的版本已更新。</span>
      <div>
        <Button size="small" disabled={allLocked} onClick={() => onRestart(writesDone)}>重新编辑</Button>
        <Button size="small" busy={saving.busy} disabled={unready} onClick={() => save({ anyway: true })}>保存为新版本</Button>
      </div>
    </section>}
    <SplitEditor share={sessionShare} onShare={onSessionShare} tabs={tabs} side={side} onSide={setSide}
      session={tryout.state
        ? <TryoutPane state={tryout.state} stale={tryout.stale} ready={Boolean(tryoutConfig?.ready)}
          chooseHarness={tryoutConfig?.chooseHarness} workspaces={workspaces} harnesses={tryoutHarnesses}
          renderSession={renderTryoutSession} onRestart={tryout.restart}
          onSwitchHarness={tryout.switchHarness} onClose={tryout.close} />
        : <aside aria-label={`编辑${kind}的会话`}>
          {session.row && renderSession
            ? renderSession(session.row, { onBusy: handleBusy, onChanged: reload, onBeforeSend, reopen: openSession, statusTick })
            : session.error ? <ErrorDetail className="desktop-form-error">{session.error}</ErrorDetail>
            : <p className="agents-empty" role="status">正在打开会话…</p>}
        </aside>}
      main={<article className="agents-detail pf-inline-scope" aria-label={`${kind}内容`} inert={allLocked}>{children}</article>} />
  </section>;
}
