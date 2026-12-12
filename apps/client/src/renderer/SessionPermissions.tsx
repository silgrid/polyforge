import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { PermissionChoice, PermissionPreset, SessionPermissions } from '../../../../packages/contract/src/index.ts';
import { HostError, hostJson } from './host-login.ts';
import { SessionIcon } from './SessionIcon.tsx';
import { toast } from './ui/index.ts';
import './session-permissions.css';

// The host words every point for the session's harness (apps/workstation/service permissions.ts): the preset's name,
// the strength tag (软约束), what it lets the session do there, and why a preset cannot start on this host. The
// page keeps no text of its own about what a point allows.

/** The chip's and the menu's name of a point: its label, then its strength tag. */
const caption = (choice: PermissionChoice) => choice.tag ? `${choice.label} · ${choice.tag}` : choice.label;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function isChoice(value: unknown): value is PermissionChoice {
  return isRecord(value) && isText(value.id) && isText(value.label) && (value.tag === undefined || isText(value.tag)) &&
    typeof value.description === 'string' && isRecord(value.access);
}

function isPreset(value: unknown): value is PermissionPreset {
  return isChoice(value) && typeof (value as PermissionPreset).available === 'boolean' &&
    ((value as PermissionPreset).reason === undefined || typeof (value as PermissionPreset).reason === 'string');
}

const reasonOf = (result: Record<string, unknown>) => typeof result.reason === 'string' ? result.reason.trim() || undefined : undefined;

async function readPermissions(path: string, signal: AbortSignal, choice?: PermissionChoice): Promise<SessionPermissions> {
  let result: Record<string, unknown>;
  try {
    result = await hostJson(path, { signal, timeoutMs: 8_000, ...(choice ? { method: 'POST', body: { access: choice.access } } : {}) });
  } catch (error) {
    // The route's own answers to a refusal carry their `reason`: the page says it, or that it has no state.
    if (error instanceof HostError && error.status !== 401 && Object.keys(error.body).length) {
      throw new Error(reasonOf(error.body) ?? '主机未返回权限状态。', { cause: error });
    }
    throw error;
  }
  const reason = reasonOf(result);
  if (!isChoice(result.requested) || (result.active !== null && !isChoice(result.active)) || !Array.isArray(result.presets) ||
      !result.presets.every(isPreset)) {
    throw new Error(reason ?? '主机未返回权限状态。');
  }
  return { requested: result.requested, active: result.active as PermissionChoice | null, presets: result.presets, reason };
}

/** The session's authorization point; read while `enabled` (a session that can still run). It applies at the next start. */
export function useSessionPermissions(id: string, enabled: boolean, running: boolean) {
  const path = enabled ? `/api/sessions/${encodeURIComponent(id)}/permissions` : undefined;
  const [value, setValue] = useState<SessionPermissions>();
  const [readable, setReadable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readRequest, refresh] = useReducer((request: number) => request + 1, 0);
  const write = useRef<AbortController | null>(null);
  const readAfterWrite = useRef(false);
  const revision = useRef(0);

  useEffect(() => () => { write.current?.abort(); }, [path]);
  useEffect(() => {
    if (!path) return;
    if (write.current) {
      readAfterWrite.current = true;
      return;
    }
    const read = new AbortController();
    const version = revision.current;
    const isCurrent = () => !read.signal.aborted && revision.current === version;
    setReadable(false);
    void readPermissions(path, read.signal).then(next => {
      if (!isCurrent()) return;
      setValue(next);
      setReadable(true);
    }, () => { if (isCurrent()) setReadable(false); });
    return () => read.abort();
  }, [path, running, readRequest]);

  async function change(choice: PermissionPreset) {
    if (!path || running || write.current || !readable || !value || !choice.available) return;
    const request = new AbortController();
    write.current = request;
    revision.current++;
    setSaving(true);
    try {
      const next = await readPermissions(path, request.signal, choice);
      if (request.signal.aborted) return;
      setValue(next);
      const text = next.requested.id === choice.id ? `已请求「${caption(next.requested)}」` : '权限已更新';
      toast(next.reason ? `${text}：${next.reason}` : text);
    } catch (failure) {
      if (request.signal.aborted) return;
      const detail = failure instanceof Error && failure.name === 'Error' ? `：${failure.message}` : '';
      toast(`权限未更改${detail}`, { tone: 'error' });
    } finally {
      if (write.current === request) write.current = null;
      if (!request.signal.aborted) {
        setSaving(false);
        if (readAfterWrite.current) {
          readAfterWrite.current = false;
          refresh();
        }
      }
    }
  }

  return { value: path ? value : undefined, readable: Boolean(path) && readable, saving, change, refresh };
}

type SessionPermissionsState = ReturnType<typeof useSessionPermissions>;

export function SessionPermissionPicker({ permissions, harness, running, blocked }: {
  permissions: SessionPermissionsState; harness: string; running: boolean; blocked: boolean;
}) {
  const { value, readable, saving, change } = permissions;
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const title = `${harness} · 会话权限`;
  const shown = value ? caption(value.requested) : '权限 —';
  // A point that is no preset (dev.30's Pi 按需确认, say) is listed as 自定义, checked, above the presets.
  const custom = value && !value.presets.some(preset => preset.id === value.requested.id) ? value.requested : undefined;
  const hasMenu = Boolean(value?.presets.length);
  const disabled = blocked || running || saving || !readable || !hasMenu;
  const expanded = open && !disabled;
  const isActive = (choice: PermissionChoice) => value?.active?.id === choice.id;
  const activeFact = value?.active && value.active.id !== value.requested.id ? `；当前生效 ${caption(value.active)}` : '';
  const hint = !value ? '主机未报告会话权限' : running ? '运行中，停止或完成后可调整权限'
    : saving ? '正在请求权限…' : !readable || !hasMenu ? '主机未报告可选权限'
      : `会话权限，当前为${shown}${activeFact}${value.reason ? `；${value.reason}` : ''}`;

  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = chip.current;
    const pane = anchor?.closest('.session-view');
    if (!expanded || !popup || !anchor || !pane) return;
    // As wide as its rows, up to 320px and the pane (desktop-surfaces.css .composer-choice-menu); as tall as the five
    // presets with their lines where the pane has the room, else it scrolls.
    const place = () => {
      const bounds = pane.getBoundingClientRect();
      const button = anchor.getBoundingClientRect();
      const left = Math.max(0, bounds.left) + 8;
      const right = Math.min(window.innerWidth, bounds.right) - 8;
      popup.style.maxWidth = `${Math.max(0, Math.min(320, right - left))}px`;
      popup.style.bottom = `${window.innerHeight - button.top + 7}px`;
      popup.style.maxHeight = `${Math.max(0, Math.min(440, button.top - Math.max(0, bounds.top) - 14))}px`;
      popup.style.left = `${Math.max(left, Math.min(button.left, right - popup.offsetWidth))}px`;
    };
    popup.showPopover();
    place();
    (popup.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? popup.querySelector('button'))?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    resize.observe(anchor);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [expanded]);

  function close() {
    setOpen(false);
    chip.current?.focus();
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
    const selected = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (selected + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  return <>
    <button ref={chip} className="session-chip session-permission" type="button" disabled={disabled}
      aria-label={value ? `会话权限，已请求 ${caption(value.requested)}，当前生效 ${value.active ? caption(value.active) : '未报告'}` : '权限未报告'}
      aria-haspopup={hasMenu ? 'menu' : undefined} aria-expanded={hasMenu ? expanded : undefined}
      aria-controls={hasMenu ? menuId : undefined} popoverTarget={hasMenu ? menuId : undefined} title={hint}
      onClick={event => { event.preventDefault(); setOpen(!open); }} onKeyDown={event => {
        if (event.key === 'ArrowDown' && !disabled) { event.preventDefault(); setOpen(true); }
      }}><SessionIcon name="shield" /><span>{shown}</span></button>
    {value && hasMenu && <div ref={menu} id={menuId} className="session-permission-menu" popover="auto"
      role="menu" aria-label={title} onToggle={event => { if (event.newState === 'closed') setOpen(false); }} onKeyDown={navigate}
      onBlur={event => { if (event.relatedTarget !== chip.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <div className="session-permission-heading" aria-hidden="true">{title}（下次启动生效）</div>
      {value.reason && <p className="session-permission-note">{value.reason}</p>}
      {custom && <button type="button" role="menuitemradio" tabIndex={-1} aria-checked="true"
        aria-label={`${caption(custom)}${isActive(custom) ? '，当前生效' : ''}`} aria-description={custom.description} onClick={close}>
        <span>{caption(custom)}{isActive(custom) && <em>当前生效</em>}<small>{custom.description}</small></span>
        <span aria-hidden="true">✓</span>
      </button>}
      {value.presets.map(preset => {
        const detail = preset.available ? preset.description : `${preset.description}本机不可用：${preset.reason ?? '主机未说明原因。'}`;
        return <button key={preset.id} type="button" role="menuitemradio" tabIndex={-1} aria-disabled={!preset.available || undefined}
          aria-label={`${caption(preset)}${isActive(preset) ? '，当前生效' : ''}`} aria-description={detail}
          aria-checked={preset.id === value.requested.id} onClick={() => {
            if (!preset.available) return;
            close();
            if (!disabled) void change(preset);
          }}>
          <span>{caption(preset)}{isActive(preset) && <em>当前生效</em>}<small>{detail}</small></span>
          {preset.id === value.requested.id && <span aria-hidden="true">✓</span>}
        </button>;
      })}
    </div>}
  </>;
}
