import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { Harness, Session, Workspace } from '@polyforge/contract';
import { MenuPopup } from '../MenuPopup.tsx';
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
  busy: boolean;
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

  const dispose = (sessionId: string | undefined) => {
    if (!sessionId) return Promise.resolve();
    if (sessionRef.current === sessionId) sessionRef.current = undefined;
    return closeRef.current?.(sessionId).catch(() => undefined) ?? Promise.resolve();
  };

  useEffect(() => () => {
    serial.current++;
    void dispose(sessionRef.current);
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
    setState({ target: chosen, signature: snapshot, busy: true });
    await dispose(previous);
    if (run !== serial.current) return;
    try {
      const session = await startTryout({ draft: id, ...chosen });
      if (run !== serial.current) {
        void dispose(session.id);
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
    serial.current++;
    setAnchor(undefined);
    const previous = sessionRef.current;
    setState(undefined);
    await dispose(previous);
  }

  const restart = () => (state ? open(state.target) : Promise.resolve());
  const switchHarness = (harness: Harness) => (state ? open({ ...state.target, harness }) : Promise.resolve());
  const stale = Boolean(state && !state.busy && config && config.signature !== state.signature);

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
    {active.map(workspace => {
      const projects = workspace.bindings.flatMap(({ profile, projects: names }) =>
        names.map(name => ({ key: `${profile}/${name}`, name })));
      return <div key={workspace.path} role="group" aria-label={workspace.name}>
        <h3 aria-hidden="true">{workspace.name}</h3>
        {projects.map(({ key, name }) => (
          <button key={key} type="button" role="menuitem" className="shell-button"
            onClick={() => onPick({ cwd: workspace.path, project: key })}>
            <span><span className="agent-menu-title"><strong>{name}</strong></span></span>
          </button>
        ))}
        {!projects.length && (
          <button type="button" role="menuitem" className="shell-button"
            onClick={() => onPick({ cwd: workspace.path })}>
            <span><span className="agent-menu-title"><strong>就在这个工作空间</strong></span></span>
          </button>
        )}
      </div>;
    })}
    {active.length > 0 && <hr />}
    <button type="button" role="menuitem" className="shell-button" onClick={() => onPick({})}>
      <span>
        <span className="agent-menu-title"><strong>不用工作空间</strong></span>
        <small>在主机根目录打开</small>
      </span>
    </button>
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
  return <aside className="draft-tryout" aria-label="试用会话">
    <div className="draft-tryout-bar">
      <p className="draft-tryout-warn" role="status">试用 · 用的是未保存的内容，会真的动手，也会用额度</p>
      <div className="draft-tryout-controls">
        <span className="draft-tryout-place">{place}</span>
        {chooseHarness && harnesses && harnesses.length > 0 && (
          <select className="pf-inline-select draft-tryout-harness" aria-label="试用 Harness"
            disabled={state.busy || !ready}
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
        <Button size="small" kind="plain" onClick={() => void onClose()}>关闭试用</Button>
      </div>
    </div>
    {stale && <section className="pf-notice draft-tryout-stale" aria-label="草稿已修改">
      <span role="status">内容已修改，重新试用</span>
      <Button size="small" busy={state.busy} disabled={!ready || state.busy} onClick={() => void onRestart()}>重新试用</Button>
    </section>}
    <div className="draft-tryout-body">
      {state.error ? <ErrorDetail className="desktop-form-error">{state.error}</ErrorDetail>
        : state.session && renderSession ? renderSession(state.session, onRestart)
        : <p className="agents-empty" role="status">正在打开试用会话…</p>}
    </div>
  </aside>;
}
