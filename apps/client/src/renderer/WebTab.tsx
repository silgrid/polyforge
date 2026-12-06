// 网页 tab (端口, PORTS polyforge#308; a desktop browser only, web-tab-context.ts webTabsHere): a dev server's page inside
// the host page, an iframe of the same origin through /preview/<port><path> (workstation/service/preview.ts forwards it
// and, for this iframe alone, drops the dev server's X-Frame-Options and CSP frame-ancestors). A toolbar goes back,
// forward, reloads, shows and takes an address on the same port and opens the page in a window of its own. Before
// loading, the tab asks the host's port list; a port not on it is asked of the host itself, whose own page (its
// pf-preview-error marker, also seen in the frame) becomes this page's state in the chosen theme: nobody listening (404)
// or no answer (502) list the usual causes and check again every 5 s, coming back to the page the user was on; a refused
// port (403) or an expired login (401) says the host's words and waits for 重试. The tab stays mounted while another tab
// of its pane is shown, so switching back does not reload the page.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, FormEvent } from 'react';
import { hostJson } from './host-login.ts';
import { usePhone } from './mobile-shell.ts';
import { webTabsHere } from './web-tab-context.ts';
import type { PaneAction, WebTab } from './pane-layout.ts';
import { validWebPath } from './pane-layout.ts';
import { previewPorts, previewTarget } from './preview-link.ts';
import { Button, EmptyState } from './ui/index.ts';
import './web-tab.css';

const retryMs = 5_000;
const followMs = 1_000;
const causes = ['服务没有启动或已经退出', '端口不对', '开发服务器没有用 /preview/<端口>/ 作 base', '服务跑在别的网络里（例如另一个容器），主机看不到它'];
// No navigation of the host page from the dev server's (a frame-busting script, a target=_top link); the rest as a page.
const sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

/** Closed: the host's answer instead of the page — its status, its title and its first line. */
type State = { kind: 'checking' } | { kind: 'live' } | { kind: 'closed'; status: number; title: string; detail: string };
/** Nobody listening or no answer: a server that may come up, so the usual causes and a check every 5 s. */
const passing = (status: number) => status === 404 || status === 502;

/** The host's own preview page in `doc` (its pf-preview-error marker) as the tab's state; undefined for a dev server's. */
function hostPage(doc: Document, port: number): State | undefined {
  const marker = doc.querySelector('meta[name="pf-preview-error"]');
  if (!marker) return;
  return { kind: 'closed', status: Number(marker.getAttribute('content')) || 502,
    title: doc.querySelector('h1')?.textContent?.trim() || `端口 ${port} 打不开`, detail: doc.querySelector('p')?.textContent?.trim() ?? '' };
}

/** The tab's page as an address on this host: /preview/<port><path>. */
const address = (port: number, path: string) => `/preview/${port}${path}`;

export function WebTabView({ tab, active, dispatch }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction> }) {
  // A phone, the phone apps and the Mac app open no 网页 tab (webTabsHere: the Mac app's bridges must stay out of a dev
  // page's reach); one their pane got from a desktop browser's layout (the host keeps one) loads no dev page and offers a
  // page of its own instead (the Mac app opens it in its own window, without the bridges).
  const phone = usePhone();
  return phone || !webTabsHere() ? <ElsewhereWebTab tab={tab} active={active} /> : <DesktopWebTab tab={tab} active={active} dispatch={dispatch} />;
}

function ElsewhereWebTab({ tab, active }: { tab: WebTab; active: boolean }) {
  return <div className="web-tab" hidden={!active} data-port={tab.port}>
    <EmptyState className="web-tab-empty" title={tab.title}
      actions={<a className="desktop-button" href={address(tab.port, tab.path)} target="_blank" rel="noopener noreferrer">打开网页</a>}>
      网页标签只在桌面浏览器里显示。
    </EmptyState>
  </div>;
}

function DesktopWebTab({ tab, active, dispatch }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction> }) {
  const { port } = tab;
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<State>({ kind: 'checking' });
  // The iframe's first address: later moves are the page's own, so the tab's path never reloads it.
  const [source, setSource] = useState(() => address(port, tab.path));
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  // The path this tab last saw its own page at: another (a reply's link to this port) moves the page there.
  const reported = useRef(tab.path);
  // The page the user is on, for a check after the server came back (the frame is gone while closed).
  const latest = useRef(tab.path);
  latest.current = tab.path;
  useEffect(() => {
    if (tab.path === reported.current) return;
    reported.current = tab.path;
    setSource(address(port, tab.path));
    setState({ kind: 'checking' });
  }, [tab.path, port]);

  const check = useCallback(async (signal?: AbortSignal) => {
    let state: State = { kind: 'live' };
    try {
      const listed = previewPorts(await hostJson('/api/preview/ports', { signal, timeoutMs: 8_000 }));
      // Not on the list: the host's own answer says why (nobody listening, a refused port, the login). It never reaches
      // a dev server then, but one that just came up answers as itself, and the frame loads it. A list the page cannot
      // read says nothing: the frame tries, and the host's page in it explains.
      if (listed && !listed.some(row => row.port === port)) {
        const answer = await fetch(address(port, latest.current), { signal, credentials: 'same-origin', cache: 'no-store' });
        state = hostPage(new DOMParser().parseFromString(await answer.text(), 'text/html'), port) ?? state;
      }
    } catch {
      // Unreadable: the frame tries.
    }
    if (!signal?.aborted) setState(state);
  }, [port]);

  useEffect(() => {
    if (state.kind !== 'checking') return;
    const reading = new AbortController();
    void check(reading.signal);
    return () => reading.abort();
  }, [state.kind, check]);

  // Nobody listening or no answer: check again every 5 s while the tab is shown; a server that comes up loads at once,
  // at the page the user was on.
  const retrying = state.kind === 'closed' && passing(state.status);
  useEffect(() => {
    if (!retrying || !active) return;
    const timer = setInterval(() => {
      setSource(address(port, latest.current));
      void check();
    }, retryMs);
    return () => clearInterval(timer);
  }, [retrying, active, check, port]);

  /** The frame's page as the tab knows it: its path and title, or the host's error page (closed). */
  const follow = useCallback(() => {
    const view = frame.current?.contentWindow;
    try {
      const doc = view?.document;
      if (!view || !doc) return;
      const closed = hostPage(doc, port);
      if (closed) {
        setState(closed);
        return;
      }
      const root = `/preview/${port}`;
      const { pathname, search, hash } = view.location;
      if (!pathname.startsWith(`${root}/`)) return;
      const path = `${pathname.slice(root.length)}${search}${hash}`;
      if (!validWebPath(port, path)) return;
      reported.current = path;
      dispatch({ type: 'web-page', id: tab.id, path, title: doc.title.trim() || `端口 ${port}` });
    } catch {
      // Another origin (a link that left the host): nothing to follow.
    }
  }, [dispatch, port, tab.id]);

  // A single-page app moves without a load event: follow its address while the tab is shown.
  useEffect(() => {
    if (state.kind !== 'live' || !active) return;
    const timer = setInterval(follow, followMs);
    return () => clearInterval(timer);
  }, [state.kind, active, follow]);

  const retry = () => {
    setSource(address(port, tab.path));
    setState({ kind: 'checking' });
  };
  const go = (step: 'back' | 'forward') => {
    try { frame.current?.contentWindow?.history[step](); } catch { /* another origin */ }
  };
  const reload = () => {
    try { frame.current?.contentWindow?.location.reload(); } catch { retry(); }
  };
  const openWindow = () => window.open(address(port, tab.path), '_blank', 'noopener');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = previewTarget((draft ?? address(port, tab.path)).trim());
    if (!target || target.port !== port) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(undefined);
    reported.current = target.path;
    dispatch({ type: 'web-page', id: tab.id, path: target.path });
    setSource(address(port, target.path));
    if (state.kind === 'live') {
      try { frame.current?.contentWindow?.location.assign(address(port, target.path)); return; } catch { /* reloads below */ }
    }
    setState({ kind: 'checking' });
  };

  return <div className="web-tab" hidden={!active} data-port={port}>
    <form className="web-tab-toolbar" onSubmit={submit} aria-label={`端口 ${port} 的网页工具条`}>
      <button type="button" className="shell-button shell-icon-button" aria-label="后退" title="后退" disabled={state.kind !== 'live'}
        onClick={() => go('back')}>←</button>
      <button type="button" className="shell-button shell-icon-button" aria-label="前进" title="前进" disabled={state.kind !== 'live'}
        onClick={() => go('forward')}>→</button>
      <button type="button" className="shell-button shell-icon-button" aria-label="刷新" title="刷新"
        onClick={state.kind === 'live' ? reload : retry}>↻</button>
      <input className="web-tab-address" aria-label="网页地址" spellCheck={false} value={draft ?? address(port, tab.path)}
        aria-invalid={invalid || undefined} title={invalid ? `只能打开 /preview/${port}/ 下的地址` : undefined}
        onChange={event => { setDraft(event.target.value); setInvalid(false); }} onBlur={() => { if (!invalid) setDraft(undefined); }} />
      <button type="button" className="shell-button shell-icon-button" aria-label="在新窗口打开" title="在新窗口打开" onClick={openWindow}>↗</button>
    </form>
    {state.kind === 'closed' ? <EmptyState className="web-tab-empty" title={state.title}
      actions={<><Button onClick={retry}>重试</Button><Button onClick={openWindow}>在新窗口打开</Button></>}>
      {passing(state.status) ? <>
        <span>每 5 秒自动重试。常见原因：</span>
        <span className="web-tab-causes">{causes.map(cause => <span key={cause}>{cause}</span>)}</span>
      </> : state.detail}
    </EmptyState>
      : state.kind === 'checking' ? <p className="web-tab-checking muted" role="status">正在连接端口 {port}…</p>
      : <iframe ref={frame} className="web-tab-frame" src={source} title={`端口 ${port} 的网页`} sandbox={sandbox} onLoad={follow} />}
  </div>;
}
