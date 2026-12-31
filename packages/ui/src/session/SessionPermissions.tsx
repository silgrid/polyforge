import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { PermissionChoice, PermissionPreset, SessionPermissions } from '@polyforge/contract';
import { HostError, hostJson } from '../kit/host-login.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { CheckIcon } from '../kit/ui/icons.tsx';
import { toast } from '../kit/ui/index.ts';
import './session-permissions.css';

const caption = (choice: PermissionChoice) => choice.tag ? `${choice.label} · ${choice.tag}` : choice.label;

async function readPermissions(path: string, signal: AbortSignal, choice?: PermissionChoice) {
  try {
    return await hostJson(path, { signal, timeoutMs: 8_000, ...(choice ? { method: 'POST', body: { access: choice.access } } : {}) }) as SessionPermissions;
  } catch (error) {
    if (error instanceof HostError && error.status !== 401 && Object.keys(error.body).length) {
      throw new Error((error.body as Partial<SessionPermissions>).reason ?? '主机未返回权限状态。', { cause: error });
    }
    throw error;
  }
}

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

function permissionHint(value: SessionPermissions | undefined, shown: string, activeFact: string, running: boolean, saving: boolean, readable: boolean) {
  if (!value) return '主机未报告会话权限';
  if (!value.presets.length) return value.reason ?? '主机未报告可选权限';
  if (running) return '运行中，停止或完成后可调整权限';
  if (saving) return '正在请求权限…';
  if (!readable) return '主机未报告可选权限';
  return `会话权限，当前为${shown}${activeFact}${value.reason ? `；${value.reason}` : ''}`;
}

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
  const custom = value && !value.presets.some(preset => preset.id === value.requested.id) ? value.requested : undefined;
  const hasMenu = Boolean(value?.presets.length || value?.reason);
  const disabled = blocked || running || saving || !readable || !hasMenu;
  const expanded = open && !disabled;
  const isActive = (choice: PermissionChoice) => value?.active?.id === choice.id;
  const activeFact = value?.active && value.active.id !== value.requested.id ? `；当前生效 ${caption(value.active)}` : '';
  const hint = permissionHint(value, shown, activeFact, running, saving, readable);

  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = chip.current;
    const pane = anchor?.closest('.session-view');
    if (!expanded || !popup || !anchor || !pane) return;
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
      <div className="session-permission-heading" aria-hidden="true">{value.presets.length ? `${title}（下次启动生效）` : title}</div>
      {value.reason && <p className="session-permission-note">{value.reason}</p>}
      {custom && <button type="button" role="menuitemradio" tabIndex={-1} aria-checked="true"
        aria-label={`${caption(custom)}${isActive(custom) ? '，当前生效' : ''}`} aria-description={custom.description} onClick={close}>
        <span>{caption(custom)}{isActive(custom) && <em>当前生效</em>}<small>{custom.description}</small></span>
        <CheckIcon />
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
          {preset.id === value.requested.id && <CheckIcon />}
        </button>;
      })}
    </div>}
  </>;
}
