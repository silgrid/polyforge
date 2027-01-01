import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { Harness, Session, Workspace } from '@polyforge/contract';
import { MenuPopup, MenuRow, ProjectRows } from '../MenuPopup.tsx';
import { Button, ErrorDetail } from '../ui/index.ts';

export type TryoutTarget = { cwd?: string; project?: string; harness?: Harness };
export type TryoutSession = Session & { opening?: string };
export type TryoutHarnessOption = { id: Harness; label: string; ready: boolean };

export type DraftTryoutConfig = {
  ready: boolean;
  signature: string;
  chooseHarness?: boolean;
};

export type DraftTryoutHost = {
  workspaces?: readonly Workspace[];
  tryoutHarnesses?: readonly TryoutHarnessOption[];
  startTryout?: (request: TryoutTarget & { draft: string }) => Promise<TryoutSession>;
  closeTryout?: (sessionId: string) => Promise<void>;
  renderTryoutSession?: (session: Session, reopen: () => Promise<void>) => ReactNode;
};

type ActiveTryout = {
  target: TryoutTarget;
  session?: TryoutSession;
  signature: string;
  error?: string;
  closeError?: string;
  busy: boolean;
  closing?: boolean;
};

function placeTitle(workspaces: readonly Workspace[], target: TryoutTarget): string {
  if (!target.cwd) return '主机根目录';
  const space = workspaces.find(item => item.path === target.cwd);
  const name = space?.name ?? target.cwd;
  if (!target.project) return name;
  const project = target.project.slice(target.project.indexOf('/') + 1);
  return `${name} · ${project}`;
}

function defaultHarness(options?: readonly TryoutHarnessOption[]): Harness | undefined {
  return options?.find(option => option.ready)?.id;
}

export function useDraftTryout({
  id,
  config,
  flush,
  startTryout,
  closeTryout,
  tryoutHarnesses,
  onOpened,
}: {
  id: string;
  config?: DraftTryoutConfig;
  flush: () => Promise<boolean>;
  startTryout?: DraftTryoutHost['startTryout'];
  closeTryout?: DraftTryoutHost['closeTryout'];
  tryoutHarnesses?: readonly TryoutHarnessOption[];
  onOpened: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement>();
  const [state, setState] = useState<ActiveTryout>();
  const serial = useRef(0);
  const sessionRef = useRef<string>(undefined);
  const signatureRef = useRef(config?.signature ?? '');
  const closeRef = useRef(closeTryout);
  signatureRef.current = config?.signature ?? '';
  closeRef.current = closeTryout;

  async function release(sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    await closeRef.current?.(sessionId);
    if (sessionRef.current === sessionId) sessionRef.current = undefined;
  }

  useEffect(() => () => {
    serial.current++;
    const sessionId = sessionRef.current;
    if (sessionId) void closeRef.current?.(sessionId).catch(() => undefined);
  }, [id]);

  async function open(target: TryoutTarget): Promise<void> {
    if (!startTryout) return;
    setAnchor(undefined);
    const chosen: TryoutTarget = config?.chooseHarness && !target.harness
      ? { ...target, harness: defaultHarness(tryoutHarnesses) }
      : target;
    const run = ++serial.current;
    const previous = sessionRef.current;
    const flushed = await flush();
    if (!flushed || run !== serial.current) return;
    const snapshot = signatureRef.current;
    onOpened();
    if (previous) {
      setState(current => (current
        ? { ...current, closing: true, closeError: undefined }
        : { target: chosen, signature: snapshot, busy: true }));
      try {
        await release(previous);
      } catch (error) {
        if (run !== serial.current) return;
        setState(current => (current
          ? { ...current, closing: false, closeError: errorText(error) }
          : { target: chosen, signature: snapshot, error: errorText(error), busy: false }));
        return;
      }
      if (run !== serial.current) return;
    }
    setState({ target: chosen, signature: snapshot, busy: true });
    try {
      const session = await startTryout({ draft: id, ...chosen });
      if (run !== serial.current) {
        void closeRef.current?.(session.id).catch(() => undefined);
        return;
      }
      sessionRef.current = session.id;
      const actualHarness = session.harness === 'unknown' ? chosen.harness : session.harness;
      setState({
        target: config?.chooseHarness ? { ...chosen, harness: actualHarness } : chosen,
        session,
        signature: snapshot,
        busy: false,
      });
    } catch (error) {
      if (run !== serial.current) return;
      setState({ target: chosen, signature: snapshot, error: errorText(error), busy: false });
    }
  }

  async function close(): Promise<void> {
    const run = ++serial.current;
    setAnchor(undefined);
    const previous = sessionRef.current;
    if (!previous) {
      setState(undefined);
      return;
    }
    setState(current => (current ? { ...current, closing: true, closeError: undefined } : undefined));
    try {
      await release(previous);
      if (run === serial.current) setState(undefined);
    } catch (error) {
      if (run !== serial.current) return;
      setState(current => (current ? { ...current, closing: false, closeError: errorText(error) } : current));
    }
  }

  const restart = () => (state ? open(state.target) : Promise.resolve());
  const switchHarness = (harness: Harness) => (state ? open({ ...state.target, harness }) : Promise.resolve());
  const stale = Boolean(state && !state.busy && !state.closing && config && config.signature !== state.signature);

  return { anchor, setAnchor, state, stale, open, close, restart, switchHarness };
}

export function TryoutPlaceMenu({ anchor, workspaces, onPick, onClose }: {
  anchor: HTMLElement;
  workspaces: readonly Workspace[];
  onPick: (target: TryoutTarget) => void;
  onClose: () => void;
}) {
  const active = workspaces.filter(item => !item.disabled);
  return <MenuPopup anchor={anchor} label="在哪里试用？" className="agent-menu" onClose={onClose}>
    <p aria-hidden="true">在哪里试用？</p>
    <ProjectRows workspaces={active} row={(cwd, project) => ({ run: () => onPick({ cwd, project }) })} />
    {active.length > 0 && <hr />}
    <MenuRow name="session" title="不用工作空间" note="在主机根目录打开" run={() => onPick({})} />
  </MenuPopup>;
}

export function TryoutPane({
  state,
  stale,
  ready,
  chooseHarness,
  workspaces,
  harnesses,
  renderSession,
  onRestart,
  onSwitchHarness,
  onClose,
}: {
  state: ActiveTryout;
  stale: boolean;
  ready: boolean;
  chooseHarness?: boolean;
  workspaces: readonly Workspace[];
  harnesses?: readonly TryoutHarnessOption[];
  renderSession?: DraftTryoutHost['renderTryoutSession'];
  onRestart: () => Promise<void>;
  onSwitchHarness: (harness: Harness) => Promise<void>;
  onClose: () => Promise<void>;
}) {
  const place = placeTitle(workspaces, state.target);
  const currentHarness = state.target.harness ?? (state.session?.harness !== 'unknown' ? state.session?.harness : undefined);
  const locked = state.busy || state.closing === true;
  return <aside className="draft-tryout" aria-label="试用会话">
    <div className="draft-tryout-bar">
      <p className="draft-tryout-warn" role="status">试用 · 用的是未保存的内容，会真的动手，也会用额度</p>
      <div className="draft-tryout-controls">
        <span className="draft-tryout-place">{place}</span>
        {chooseHarness && harnesses && harnesses.length > 0 && (
          <select className="pf-inline-select draft-tryout-harness" aria-label="试用 Harness"
            disabled={locked || !ready}
            value={currentHarness ?? ''}
            onChange={event => {
              const next = event.target.value as Harness;
              if (next) void onSwitchHarness(next);
            }}>
            {harnesses.map(option => (
              <option key={option.id} value={option.id} disabled={!option.ready}>
                {option.ready ? option.label : `${option.label}（未就绪）`}
              </option>
            ))}
          </select>
        )}
        <Button size="small" kind="plain" busy={state.closing} disabled={state.closing} onClick={() => void onClose()}>关闭试用</Button>
      </div>
    </div>
    {state.closeError && <ErrorDetail className="desktop-form-error">{state.closeError}</ErrorDetail>}
    {stale && <section className="pf-notice draft-tryout-stale" aria-label="草稿已修改">
      <span role="status">内容已修改，重新试用</span>
      <Button size="small" busy={locked} disabled={!ready || locked} onClick={() => void onRestart()}>重新试用</Button>
    </section>}
    <div className="draft-tryout-body">
      {state.error ? <ErrorDetail className="desktop-form-error">{state.error}</ErrorDetail>
        : state.session && renderSession ? renderSession(state.session, onRestart)
        : <p className="agents-empty" role="status">正在打开试用会话…</p>}
    </div>
  </aside>;
}
