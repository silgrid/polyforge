// The iframe loads the frame page at the preview origin (/frame/?to=<the address>,
// packages/files/src/preview-frame.ts), which holds the shown page in a frame of its own. That origin is another than
// this page's, so the shown page reaches neither this page's window (the Mac app's bridges are on it) nor the host's
// API with the owner's login. The frame page reports by postMessage what this page cannot read across origins; a path
// in it is taken only under the tab's own base (preview-link.ts previewTarget).
// A frame page that never reports means the preview port does not reach the host (a tunnel, a proxy or a firewall that
// passes only the host's port).
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Dispatch, FormEvent } from 'react';
import { hostJson } from '../kit/host-login.ts';
import { dataImage } from '../kit/image-zoom.ts';
import { OpenImageZoom } from '../kit/ImageZoom.tsx';
import type { ZoomImage } from '../kit/ImageZoom.tsx';
import { phoneShell, usePhone } from '../kit/mobile-shell.ts';
import { PreviewOriginContext } from '../kit/web-tab-context.ts';
import type { PaneAction, WebTab } from './pane-layout.ts';
import { atPreviewOrigin, baseName, basePort, previewList, previewTarget, readableAddress, writtenAddress } from '../kit/preview-link.ts';
import { Button, EmptyState } from '../kit/ui/index.ts';
import './web-tab.css';

const retryMs = 5_000;
/** How long the frame page may take to report before the preview port counts as unreachable. */
const readyMs = 8_000;
const causes = ['服务没有启动或已经退出', '端口不对', '开发服务器没有用 /preview/<端口>/ 作 base', '服务跑在别的网络里（例如另一个容器），主机看不到它'];
// The frame page runs as its own (the preview) origin, not this page's; no navigation of the host page from the dev
// server's (a frame-busting script, a target=_top link); the rest as a page.
const sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

/** `closed`: the host's answer instead of the page. `unreachable`: the frame page never reported. */
type State = { kind: 'checking' } | { kind: 'live' } | { kind: 'unreachable' } | { kind: 'closed'; status: number; title: string; detail: string };
/** A server that may come up: checked again every 5 s. */
const passing = (status: number) => status === 404 || status === 502;

/** The pf-preview-error marker is on the host's own pages only; undefined for a dev server's. */
function hostPage(doc: Document, port: number): State | undefined {
  const marker = doc.querySelector('meta[name="pf-preview-error"]');
  if (!marker) return;
  return { kind: 'closed', status: Number(marker.getAttribute('content')) || 502,
    title: doc.querySelector('h1')?.textContent?.trim() || `端口 ${port} 打不开`, detail: doc.querySelector('p')?.textContent?.trim() ?? '' };
}

const text = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : fallback;

export function WebTabView({ tab, active, dispatch }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction> }) {
  // A phone opens no tab for a port, and nothing opens one without a preview origin; one that came with another
  // window's layout (the host keeps one) loads no page here and offers a page of its own.
  const phone = usePhone();
  const origin = useContext(PreviewOriginContext);
  const apart = phone && basePort(tab.base) !== undefined;
  return apart || !origin ? <ElsewhereWebTab tab={tab} active={active} phone={phone} reading={!apart && origin === undefined} />
    : <LoadedWebTab tab={tab} active={active} dispatch={dispatch} origin={origin} />;
}

function ElsewhereWebTab({ tab, active, phone, reading }: { tab: WebTab; active: boolean; phone: boolean; reading: boolean }) {
  return <div className="web-tab" hidden={!active} data-base={tab.base}>
    <EmptyState className="web-tab-empty" title={tab.title}
      actions={<a className="desktop-button" href={`${tab.base}${tab.path}`} target="_blank" rel="noopener noreferrer">打开网页</a>}>
      {reading ? '正在读取主机的预览端口…' : phone ? '这个网页在手机上要单独打开。' : '这台主机没有预览端口，网页标签打不开，可以在新页面打开。'}
    </EmptyState>
  </div>;
}

function LoadedWebTab({ tab, active, dispatch, origin }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction>; origin: string }) {
  const { base } = tab;
  const port = basePort(base);
  const name = baseName(base);
  const address = `${base}${tab.path}`;
  const frame = useRef<HTMLIFrameElement>(null);
  // Only a port is asked after before its page loads.
  const starting: 'checking' | 'live' = port ? 'checking' : 'live';
  const [state, setState] = useState<State>({ kind: starting });
  // The frame page's first address: later moves are the page's own, so the tab's path never reloads it. `load` counts
  // fresh loads of the same address (重试, the address opened again).
  const [source, setSource] = useState(() => ({ path: tab.path, load: 0 }));
  const [ready, setReady] = useState(false);
  const [picture, setPicture] = useState<ZoomImage>();
  // What the owner typed; else the address bar shows the page's address for reading, and is copied and taken as it is.
  const [draft, setDraft] = useState<string>();
  const shownAddress = readableAddress(address);
  const written = (text: string) => text === shownAddress ? address : writtenAddress(text.trim(), base);
  const [invalid, setInvalid] = useState(false);
  // The path this tab last saw its own page at: another (a reply's link to this base) moves the page there.
  const reported = useRef(tab.path);
  const loads = useRef(tab.loads);
  // For a check after the server came back: the frame is gone while closed.
  const latest = useRef(tab.path);
  latest.current = tab.path;
  const reload = (path: string) => {
    setSource(current => ({ path, load: current.load + 1 }));
    setReady(false);
  };
  /** Loads `path` as a new tab would: a port is asked after first. */
  const restart = (path: string) => {
    reload(path);
    setState({ kind: starting });
  };
  useEffect(() => {
    if (tab.path === reported.current && tab.loads === loads.current) return;
    reported.current = tab.path;
    loads.current = tab.loads;
    restart(tab.path);
  }, [tab.path, tab.loads]);

  const check = useCallback(async (signal?: AbortSignal) => {
    if (!port) return;
    let state: State = { kind: 'live' };
    try {
      const listed = previewList(await hostJson('/api/preview/ports', { signal, timeoutMs: 8_000 }))?.ports;
      // Not on the list: the host's own answer says why (nobody listening, a refused port, the login). It never reaches
      // a dev server then, but one that just came up answers as itself, and the frame loads it. A list the page cannot
      // read says nothing: the frame tries, and the host's page in it explains.
      if (listed && !listed.some(row => row.port === port)) {
        const answer = await fetch(`${base}${latest.current}`, { signal, credentials: 'same-origin', cache: 'no-store' });
        state = hostPage(new DOMParser().parseFromString(await answer.text(), 'text/html'), port) ?? state;
      }
    } catch {
    }
    if (!signal?.aborted) setState(state);
  }, [base, port]);

  useEffect(() => {
    if (state.kind !== 'checking') return;
    const reading = new AbortController();
    void check(reading.signal);
    return () => reading.abort();
  }, [state.kind, check]);

  // Nobody listening or no answer: check again every 5 s while the tab is shown; a server that comes up loads at once,
  // at the page the user was on.
  const retrying = !!port && state.kind === 'closed' && passing(state.status);
  useEffect(() => {
    if (!retrying || !active) return;
    const timer = setInterval(() => {
      reload(latest.current);
      void check();
    }, retryMs);
    return () => clearInterval(timer);
  }, [retrying, active, check]);

  // The frame page's reports: from that frame's window and the preview origin only, shown and never obeyed.
  useEffect(() => {
    if (state.kind !== 'live') return;
    const hear = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (event.origin !== origin || !frame.current || event.source !== frame.current.contentWindow || data?.pf !== 'web-tab') return;
      if (data.kind === 'ready') setReady(true);
      else if (data.kind === 'closed') {
        setState({ kind: 'closed', status: typeof data.status === 'number' ? data.status : 502, title: text(data.title, `${name} 打不开`),
          detail: text(data.detail, '') });
      } else if (data.kind === 'page' && typeof data.path === 'string') {
        const target = previewTarget(data.path);
        if (target?.base !== base) return;
        reported.current = target.path;
        dispatch({ type: 'web-page', id: tab.id, path: target.path, title: text(data.title, name) });
      } else if (data.kind === 'image' && active && !port && typeof data.src === 'string') {
        // Not one the zoom shows (an SVG): a picture that links to itself opens its link then.
        if (!dataImage(data.src)) return frame.current.contentWindow?.postMessage({ pf: 'web-tab', command: 'follow' }, origin);
        const image = { src: data.src, name: text(data.name, '') };
        // A double click sends the picture twice.
        setPicture(open => open ?? image);
      }
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [state.kind, origin, base, port, name, active, dispatch, tab.id]);

  // The frame page reports at once: without a word the preview port does not reach the host (a tunnel, a proxy or a
  // firewall that passes only the host's port).
  useEffect(() => {
    if (state.kind !== 'live' || ready) return;
    const timer = setTimeout(() => setState({ kind: 'unreachable' }), readyMs);
    return () => clearTimeout(timer);
  }, [state.kind, ready, source]);

  const tell = (command: 'back' | 'forward' | 'reload' | 'go', path?: string) =>
    frame.current?.contentWindow?.postMessage({ pf: 'web-tab', command, ...(path !== undefined && { path }) }, origin);
  const retry = () => restart(tab.path);
  const openWindow = () => window.open(atPreviewOrigin(address, origin), '_blank', 'noopener');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = previewTarget(written(draft ?? shownAddress));
    if (target?.base !== base) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(undefined);
    reported.current = target.path;
    dispatch({ type: 'web-page', id: tab.id, path: target.path });
    if (state.kind === 'live' && ready) {
      tell('go', `${base}${target.path}`);
      return;
    }
    restart(target.path);
  };
  const live = state.kind === 'live' && ready;
  const android = phoneShell() === 'android';
  const actions = <><Button onClick={retry}>重试</Button>{!android && <Button onClick={openWindow}>在新窗口打开</Button>}</>;
  const frameSource = `${origin}/frame/?to=${encodeURIComponent(`${base}${source.path}`)}`;

  return <div className="web-tab" hidden={!active} data-base={base}>
    <form className="web-tab-toolbar" onSubmit={submit} aria-label={`${name} 的网页工具条`}>
      <button type="button" className="shell-button shell-icon-button" aria-label="后退" title="后退" disabled={!live}
        onClick={() => tell('back')}>←</button>
      <button type="button" className="shell-button shell-icon-button" aria-label="前进" title="前进" disabled={!live}
        onClick={() => tell('forward')}>→</button>
      <button type="button" className="shell-button shell-icon-button" aria-label="刷新" title="刷新"
        onClick={live ? () => tell('reload') : retry}>↻</button>
      <input className="web-tab-address" aria-label="网页地址" spellCheck={false} value={draft ?? shownAddress}
        aria-invalid={invalid || undefined} title={invalid ? port ? `只能打开 ${base}/ 下的地址` : `只能打开 ${readableAddress(base)} 里的网页、文本和图片` : undefined}
        onChange={event => { setDraft(event.target.value); setInvalid(false); }} onBlur={() => { if (!invalid) setDraft(undefined); }}
        onCopy={event => {
          const { value, selectionStart, selectionEnd } = event.currentTarget;
          const selected = value.slice(selectionStart ?? 0, selectionEnd ?? value.length);
          if (!selected) return;
          event.clipboardData.setData('text/plain', written(selected));
          event.preventDefault();
        }} />
      {!android && <button type="button" className="shell-button shell-icon-button" aria-label="在新窗口打开" title="在新窗口打开" onClick={openWindow}>↗</button>}
    </form>
    {state.kind === 'closed' ? <EmptyState className="web-tab-empty" title={state.title} actions={actions}>
      {retrying ? <>
        <span>每 5 秒自动重试。常见原因：</span>
        <span className="web-tab-causes">{causes.map(cause => <span key={cause}>{cause}</span>)}</span>
      </> : state.detail}
    </EmptyState>
      : state.kind === 'unreachable' ? <EmptyState className="web-tab-empty" title={`预览端口连不上（${new URL(origin).host}）`} actions={actions}>
        网页标签从主机的预览端口载入网页。经 SSH 隧道、外层代理访问主机，或主机前有防火墙时，预览端口也要转发、放行。
        {android && '安卓应用用内置 Tailscale 连接时打不开，可在应用的「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。'}
      </EmptyState>
      : state.kind === 'checking' ? <p className="web-tab-checking muted" role="status">正在连接端口 {port}…</p>
      : <iframe ref={frame} key={source.load} className="web-tab-frame" src={frameSource} title={`${name} 的网页`} sandbox={sandbox} />}
    {picture && <OpenImageZoom image={picture} trigger={frame} onClose={() => setPicture(undefined)} />}
  </div>;
}
