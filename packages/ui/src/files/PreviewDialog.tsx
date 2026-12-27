// 「端口」: the ports a dev server listens on
// inside the host (packages/files/src/preview.ts, GET /api/preview/ports), each with its command, folder and who
// started it. On a desktop the rail's 「端口 N」 at its foot, beside 「设置」, opens a small popover above
// it: a row opens the port in a 网页 tab of the selected pane (WebTab.tsx), 新窗口 in a page of its own, 复制地址 copies
// the address — the host's preview origin's when it names one; without one a row opens a page of its own.
// On a phone (the drawer's 「端口」, the same icon and count) the same list is a dialog and a row opens a page of its own.
// The ports the system handed out are folded into 「其他 N 个」, and the count leaves them out.
// The list is read again every 5 s while it is open; the button's count every 30 s while the page is shown.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { hostJson } from '@polyforge/ui/kit/browser';
import { atPreviewOrigin, previewList } from '@polyforge/ui/kit/browser';
import type { PortOwner, PreviewPort } from '@polyforge/ui/kit/browser';
import { Button, Dialog, toast } from '@polyforge/ui/kit/components';
import './preview-dialog.css';

type Read = { ports?: PreviewPort[]; origin?: string | null; error?: string; loading: boolean };
const openMs = 5_000;
const idleMs = 30_000;
/** From here on the system hands out ports by itself: what tests and tools listen on for a moment. */
const systemPorts = 32_768;
const chosenCount = (ports?: PreviewPort[]) => ports?.filter(row => row.port < systemPorts).length;

/** The host's port list, read at once and then every `everyMs` while the page is shown (none: once); `off`: not read. */
function usePorts(everyMs?: number, off = false) {
  const [read, setRead] = useState<Read>({ loading: true });
  const current = useRef<AbortController>(undefined);
  const load = useCallback(() => {
    current.current?.abort();
    const reading = new AbortController();
    current.current = reading;
    setRead(previous => ({ ...previous, loading: true }));
    hostJson('/api/preview/ports', { signal: reading.signal, timeoutMs: 8_000 }).then(value => {
      if (reading.signal.aborted) return;
      const list = previewList(value);
      setRead(list ? { ...list, loading: false } : { error: '主机返回了无效的端口列表。', loading: false });
    }, (error: unknown) => {
      if (reading.signal.aborted) return;
      setRead({ error: error instanceof Error ? error.message : '无法读取端口列表。', loading: false });
    });
  }, []);
  useEffect(() => {
    if (off) return;
    load();
    const timer = everyMs ? setInterval(() => { if (document.visibilityState === 'visible') load(); }, everyMs) : undefined;
    return () => {
      clearInterval(timer);
      current.current?.abort();
    };
  }, [load, everyMs, off]);
  return { ...read, load };
}

/** Hears the host's preview origin when a read names it: a failed read, or this 端口 going away as a phone is turned, leaves open 网页 tabs their page. */
type OnOrigin = (origin: string | null) => void;
function useReportedOrigin(origin: string | null | undefined, onOrigin?: OnOrigin) {
  useEffect(() => {
    if (origin !== undefined) onOrigin?.(origin);
  }, [origin, onOrigin]);
}

/** Who started a port, in the page's words: the session's title, 终端, the work item; nothing when unknown. */
export function ownerLabel(owner: PortOwner | null, sessionTitle: (id: string) => string | undefined): string | undefined {
  if (!owner) return undefined;
  if (owner.kind === 'terminal') return '终端';
  if (owner.kind === 'work-item') return `工单 ${owner.id}`;
  return sessionTitle(owner.id) ?? `会话 ${owner.id.slice(0, 8)}`;
}

const hint = <>开发服务器要以 <code>/preview/端口/</code> 为 base 启动（例如 <code>vite --base /preview/5173/</code>），页面才能正常加载。只列 1024 以上、
  与主机服务同一用户的端口。</>;

/**
 * The list itself: the rows, or why there are none. `onOpen` opens a row in a 网页 tab; without it a row is a link.
 * `origin`: the host's preview origin, where a row's page opens and whose address is copied (none: this page's).
 */
function PortRows({ read, sessionTitle, onOpen, origin }: {
  read: Read; sessionTitle: (id: string) => string | undefined; onOpen?: (port: number) => void; origin?: string | null;
}) {
  const { ports, error } = read;
  if (error) return <p role="alert" className="preview-error">{error}</p>;
  if (!ports) return <p role="status" className="muted">正在读取…</p>;
  if (!ports.length) return <p role="status" className="preview-empty muted">主机里现在没有可预览的端口。{hint}</p>;
  const copy = (port: number) => {
    const address = new URL(atPreviewOrigin(`/preview/${port}/`, origin), location.href).href;
    navigator.clipboard.writeText(address).then(() => toast(`已复制 ${address}`), () => toast('无法复制地址。', { tone: 'error' }));
  };
  const line = (row: PreviewPort) => {
    const owner = ownerLabel(row.owner, sessionTitle);
    const href = atPreviewOrigin(`/preview/${row.port}/`, origin);
    const body: ReactNode = <>
      <strong>{row.port}</strong>
      <span className="preview-port-detail"><span>{row.process ?? '未知进程'}</span>
        {(row.cwd || owner) && <small>{[row.cwd, owner].filter(Boolean).join(' · ')}</small>}</span>
    </>;
    return <li key={row.port} data-port={row.port}>
      {onOpen ? <button type="button" className="preview-port-open" aria-label={`在网页标签打开端口 ${row.port}`} onClick={() => onOpen(row.port)}>{body}</button>
        : <a className="preview-port-open" href={href} target="_blank" rel="noopener noreferrer" aria-label={`打开端口 ${row.port} 的预览`}>{body}</a>}
      {onOpen && <a className="preview-port-action" href={href} target="_blank" rel="noopener noreferrer"
        aria-label={`在新窗口打开端口 ${row.port}`} title="在新窗口打开">新窗口</a>}
      <button type="button" className="preview-port-action" aria-label={`复制端口 ${row.port} 的地址`} title="复制地址" onClick={() => copy(row.port)}>复制</button>
    </li>;
  };
  const chosen = ports.filter(row => row.port < systemPorts);
  const others = ports.filter(row => row.port >= systemPorts);
  return <>
    {chosen.length > 0 && <ul className="preview-ports" aria-label="可预览的端口">{chosen.map(line)}</ul>}
    {others.length > 0 && <details className="preview-others"><summary>其他 {others.length} 个</summary>
      <ul className="preview-ports" aria-label="其他端口">{others.map(line)}</ul></details>}
  </>;
}

/** 「ⓘ」: how a dev server serves under the host, folded away (ui-audit P-B1). */
function Help() {
  return <details className="preview-help"><summary aria-label="端口说明" title="端口说明">ⓘ</summary><p className="muted">{hint}</p></details>;
}

/** The phone's 「端口」 (the drawer): a dialog; a row opens a page of its own. */
export function PreviewDialog({ onClose, sessionTitle }: { onClose: () => void; sessionTitle: (id: string) => string | undefined }) {
  const read = usePorts(openMs);
  return <Dialog title="端口" onClose={onClose} className="preview-dialog"
    footer={<Button onClick={read.load} disabled={read.loading}>{read.loading ? '正在读取…' : '刷新'}</Button>}>
    <Help />
    <PortRows read={read} sessionTitle={sessionTitle} />
  </Dialog>;
}

/** The count of the listening ports the user chose, on the 端口 icon's corner (none while it is not known or zero). */
function Count({ count }: { count?: number }) {
  return count ? <span className="shell-preview-count" aria-hidden="true">{count}</span> : null;
}

/** The phone drawer's 端口: the desktop's icon and count; it opens the dialog through `onClick`. */
export function PortsButton({ disabled, onClick, onOrigin, icon }: { disabled: boolean; onClick: () => void; onOrigin?: OnOrigin; icon: ReactNode }) {
  const read = usePorts(idleMs, disabled);
  const count = chosenCount(read.ports);
  useReportedOrigin(read.origin, onOrigin);
  return <button type="button" className="shell-button shell-icon-button shell-preview-nav" disabled={disabled} aria-haspopup="dialog"
    aria-label="端口" title="端口" aria-description={count === undefined ? undefined : `${count} 个在监听`} onClick={onClick}>
    {icon}<Count count={count} /></button>;
}

/**
 * The desktop rail's 端口 icon, the listening ports' count on its corner, and its popover above it. `onOpen` opens a row
 * in a 网页 tab; without it (a host that names no preview origin) a row opens a page of its own (the Mac app's preview
 * window).
 */
export function PortsPopover({ disabled, sessionTitle, onOpen, onOrigin, icon }: {
  disabled: boolean; sessionTitle: (id: string) => string | undefined; onOpen?: (port: number) => void;
  onOrigin?: OnOrigin; icon: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const read = usePorts(open ? openMs : idleMs, disabled);
  const count = chosenCount(read.ports);
  const origin = disabled ? undefined : read.origin;
  useReportedOrigin(origin, onOrigin);

  /** Above the button, its left edge on the button's, inside the window. */
  function place() {
    const button = trigger.current?.getBoundingClientRect();
    const element = popup.current;
    if (!button || !element) return;
    element.style.bottom = `${Math.max(8, window.innerHeight - button.top + 6)}px`;
    element.style.setProperty('--ports-left', `${button.left}px`);
    element.style.maxHeight = `${Math.max(160, button.top - 14)}px`;
  }
  useLayoutEffect(() => { if (open) place(); });

  // As the version popover: closes on Esc, a press or focus outside, and the window losing focus (an iframe among them).
  useEffect(() => {
    if (!open) return;
    const element = popup.current;
    const elsewhere = (target: EventTarget | null) =>
      !(target instanceof Node && (element?.contains(target) || trigger.current?.contains(target)));
    const close = () => { if (element?.matches(':popover-open')) element.hidePopover(); };
    const pointer = (event: PointerEvent) => { if (elsewhere(event.target)) close(); };
    const focus = (event: FocusEvent) => { if (elsewhere(event.target)) close(); };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('focusin', focus, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('focusin', focus, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  const choose = onOpen && ((port: number) => {
    popup.current?.hidePopover();
    onOpen(port);
  });

  return <>
    <button ref={trigger} type="button" className="shell-button shell-preview-nav" disabled={disabled} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} aria-label="端口" title="端口"
      aria-description={count === undefined ? undefined : `${count} 个在监听`}>
      {icon}<Count count={count} /></button>
    <div ref={popup} id={id} className="ports-popover" popover="auto" role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1}
      onBeforeToggle={event => {
        if (event.newState !== 'open') return;
        place();
        setOpen(true);
      }}
      onToggle={event => {
        if (event.newState === 'open') return;
        setOpen(false);
        if (!document.activeElement || event.currentTarget.contains(document.activeElement)) trigger.current?.focus();
      }}>
      <div className="ports-popover-head"><h2 id={`${id}-title`}>端口</h2><Help /></div>
      {open && <PortRows read={read} sessionTitle={sessionTitle} onOpen={choose} origin={origin} />}
    </div>
  </>;
}
