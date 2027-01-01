// The shown page sits on another origin, so it reaches neither the app's bridges nor the host's API with the login.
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
const readyMs = 8_000;
const causes = ['服务没有启动或已经退出', '端口不对', '开发服务器没有用 /preview/<端口>/ 作 base', '服务运行在其他网络中（例如另一个容器），主机无法访问'];
const sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

type State = { kind: 'checking' } | { kind: 'live' } | { kind: 'unreachable' } | { kind: 'closed'; status: number; title: string; detail: string };
const passing = (status: number) => status === 404 || status === 502;

function hostPage(doc: Document, port: number): State | undefined {
  const marker = doc.querySelector('meta[name="pf-preview-error"]');
  if (!marker) return;
  return { kind: 'closed', status: Number(marker.getAttribute('content')) || 502,
    title: doc.querySelector('h1')?.textContent?.trim() || `端口 ${port} 打不开`, detail: doc.querySelector('p')?.textContent?.trim() ?? '' };
}

const text = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : fallback;

export function WebTabView({ tab, active, dispatch }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction> }) {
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
      {reading ? '正在读取主机的预览端口…' : phone ? '这个网页在手机上要单独打开。' : '此主机没有预览端口，网页标签无法打开，可以在新页面打开。'}
    </EmptyState>
  </div>;
}

function LoadedWebTab({ tab, active, dispatch, origin }: { tab: WebTab; active: boolean; dispatch: Dispatch<PaneAction>; origin: string }) {
  const { base } = tab;
  const port = basePort(base);
  const name = baseName(base);
  const address = `${base}${tab.path}`;
  const frame = useRef<HTMLIFrameElement>(null);
  const starting: 'checking' | 'live' = port ? 'checking' : 'live';
  const [state, setState] = useState<State>({ kind: starting });
  const [source, setSource] = useState(() => ({ path: tab.path, load: 0 }));
  const [ready, setReady] = useState(false);
  const [picture, setPicture] = useState<ZoomImage>();
  const [draft, setDraft] = useState<string>();
  const shownAddress = readableAddress(address);
  const written = (text: string) => text === shownAddress ? address : writtenAddress(text.trim(), base);
  const [invalid, setInvalid] = useState(false);
  const reported = useRef(tab.path);
  const loads = useRef(tab.loads);
  const latest = useRef(tab.path);
  latest.current = tab.path;
  const reload = (path: string) => {
    setSource(current => ({ path, load: current.load + 1 }));
    setReady(false);
  };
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

  const retrying = !!port && state.kind === 'closed' && passing(state.status);
  useEffect(() => {
    if (!retrying || !active) return;
    const timer = setInterval(() => {
      reload(latest.current);
      void check();
    }, retryMs);
    return () => clearInterval(timer);
  }, [retrying, active, check]);

  // Only from that frame's window and the preview origin; shown, never obeyed.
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
        if (!dataImage(data.src)) return frame.current.contentWindow?.postMessage({ pf: 'web-tab', command: 'follow' }, origin);
        const image = { src: data.src, name: text(data.name, '') };
        setPicture(open => open ?? image);
      }
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [state.kind, origin, base, port, name, active, dispatch, tab.id]);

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
      : state.kind === 'unreachable' ? <EmptyState className="web-tab-empty" title={`预览端口无法连接（${new URL(origin).host}）`} actions={actions}>
        网页标签从主机的预览端口载入网页。经 SSH 隧道、外层代理访问主机，或主机前有防火墙时，预览端口也要转发、放行。
        {android && '安卓应用用内置 Tailscale 连接时打不开，可在应用的「设置 → Tailscale 连接方式」改用手机上的 Tailscale App。'}
      </EmptyState>
      : state.kind === 'checking' ? <p className="web-tab-checking muted" role="status">正在连接端口 {port}…</p>
      : <iframe ref={frame} key={source.load} className="web-tab-frame" src={frameSource} title={`${name} 的网页`} sandbox={sandbox} />}
    {picture && <OpenImageZoom image={picture} trigger={frame} onClose={() => setPicture(undefined)} />}
  </div>;
}
