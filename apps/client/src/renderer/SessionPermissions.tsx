import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { harnessLabel } from '../shared/contract.ts';
import { HostError, hostJson } from './host-login.ts';
import { SessionIcon } from './SessionIcon.tsx';
import { toast } from './ui/index.ts';
import './session-permissions.css';

const permissionLabels = { confirm: '按需确认', workspace: '项目内授权', 'read-only': '只读' } as const;
type PermissionProfile = keyof typeof permissionLabels;
// Pi's profiles offer only the workspace file tools: no terminal commands, network or files outside the project; 按需确认
// asks before each write. Claude's 按需确认 is Claude Code's native default mode (adapters/claude.ts `--permission-mode
// default`), whose native rules ask before an edit, a command or a web request; its restricted profiles have only the
// workspace file tools, Claude asks before each call of theirs and the host puts it to the user, 允许一次 or 拒绝
// (adapters/claude.ts approveRequest; the dialogs counted in claude-restricted.test.ts).
const piDescriptions: Record<PermissionProfile, string> = {
  confirm: '只能访问项目文件，修改需逐项确认；不能运行命令或联网。',
  workspace: '只能访问项目文件，可直接修改；不能运行命令或联网。',
  'read-only': '只能读取项目文件；不能修改、运行命令或联网。',
};
const claudeDescriptions: Record<PermissionProfile, string> = {
  confirm: '可运行命令和联网；改文件、运行命令或联网前先问你（按 Claude 原生规则）。',
  workspace: '只能访问项目文件，每次读写前先问你；不能运行命令或联网。',
  'read-only': '只能读取项目文件，每次读取前先问你；不能修改、运行命令或联网。',
};
/** What `profile` lets the session do; `harness` is the session view's value: `pi`, else the harness label. */
const permissionDescription = (profile: PermissionProfile, harness: string) =>
  (harness === harnessLabel('claude') ? claudeDescriptions : piDescriptions)[profile];
/**
 * What a session without a profile runs with: the Pi and Claude native defaults run terminal commands unconfirmed and
 * load skills. `harness` is the session view's value: `pi`, else the harness label.
 */
const nativeDescription = (harness: string) => {
  const name = harness === 'pi' ? 'Pi' : harness === harnessLabel('claude') ? 'Claude' : undefined;
  return name ? `下次启动按 ${name} 原生默认：可直接运行命令并加载技能。` : '下次启动由原生运行时决定权限。';
};
type PermissionFacts = {
  requested?: PermissionProfile;
  active?: PermissionProfile;
  available: PermissionProfile[];
  reason?: string;
};

function isPermissionProfile(value: unknown): value is PermissionProfile {
  return typeof value === 'string' && Object.hasOwn(permissionLabels, value);
}

const reasonOf = (result: Record<string, unknown>) => typeof result.reason === 'string' ? result.reason.trim() || undefined : undefined;

async function readPermissions(path: string, signal: AbortSignal, profile?: PermissionProfile | null): Promise<PermissionFacts> {
  let result: Record<string, unknown>;
  try {
    result = await hostJson(path, { signal, timeoutMs: 8_000, ...(profile !== undefined ? { method: 'POST', body: { profile } } : {}) });
  } catch (error) {
    // The route's own answers to a refusal word it in English: the page says their `reason`, or that it has no state.
    if (error instanceof HostError && error.status !== 401 && Object.keys(error.body).length) {
      throw new Error(reasonOf(error.body) ?? '主机未返回权限档状态。', { cause: error });
    }
    throw error;
  }
  const reason = reasonOf(result);
  if (!Array.isArray(result.available)) throw new Error(reason ?? '主机未返回权限档状态。');
  return {
    requested: isPermissionProfile(result.requested) ? result.requested : undefined,
    active: isPermissionProfile(result.active) ? result.active : undefined,
    available: [...new Set(result.available.filter(isPermissionProfile))],
    reason,
  };
}

/** The session's permission profile; read while `enabled` (a session that can still run). */
export function useSessionPermissions(id: string, enabled: boolean, running: boolean) {
  const path = enabled ? `/api/sessions/${encodeURIComponent(id)}/permissions` : undefined;
  const [value, setValue] = useState<PermissionFacts>();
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

  async function change(profile: PermissionProfile | null) {
    if (!path || running || write.current || !readable || !value) return;
    if (profile === null ? !value.requested : !value.available.includes(profile)) return;
    const request = new AbortController();
    write.current = request;
    revision.current++;
    setSaving(true);
    try {
      const next = await readPermissions(path, request.signal, profile);
      if (request.signal.aborted) return;
      setValue(next);
      const text = profile === null && !next.requested ? '下次启动使用原生默认权限'
        : profile && next.requested === profile ? `已请求「${permissionLabels[profile]}」` : '权限档已更新';
      toast(next.reason ? `${text}：${next.reason}` : text);
    } catch (failure) {
      if (request.signal.aborted) return;
      const detail = failure instanceof Error && failure.name === 'Error' ? `：${failure.message}` : '';
      toast(`权限档未更改${detail}`, { tone: 'error' });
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

type SessionPermissions = ReturnType<typeof useSessionPermissions>;

export function SessionPermissionPicker({ permissions, harness, running, blocked }: {
  permissions: SessionPermissions; harness: string; running: boolean; blocked: boolean;
}) {
  const { value, readable, saving, change } = permissions;
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const title = `${harness} · 会话权限`;
  const displayed = value?.requested ?? value?.active;
  const caption = displayed ? permissionLabels[displayed] : '权限档 —';
  // A requested profile the workstation no longer offers can still be cleared from the menu.
  const stale = Boolean(value?.requested && !value.available.includes(value.requested));
  const hasMenu = Boolean(value?.available.length) || stale;
  const disabled = blocked || running || saving || !readable || !hasMenu;
  const expanded = open && !disabled;
  const activeFact = value?.active && value.active !== value.requested ? `；当前生效 ${permissionLabels[value.active]}` : '';
  const hint = !value ? '主机未报告会话权限档' : running ? '运行中，停止或完成后可调整权限档'
    : saving ? '正在请求权限档…' : !readable || !hasMenu ? '主机未报告可选权限档'
      : `会话权限，当前为${caption}${activeFact}${value.reason ? `；${value.reason}` : ''}`;

  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = chip.current;
    const pane = anchor?.closest('.session-view');
    if (!expanded || !popup || !anchor || !pane) return;
    // As wide as its rows, up to 320px and the pane (desktop-surfaces.css .composer-choice-menu).
    const place = () => {
      const bounds = pane.getBoundingClientRect();
      const button = anchor.getBoundingClientRect();
      const left = Math.max(0, bounds.left) + 8;
      const right = Math.min(window.innerWidth, bounds.right) - 8;
      popup.style.maxWidth = `${Math.max(0, Math.min(320, right - left))}px`;
      popup.style.bottom = `${window.innerHeight - button.top + 7}px`;
      popup.style.maxHeight = `${Math.max(0, Math.min(260, button.top - Math.max(0, bounds.top) - 14))}px`;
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
      aria-label={value ? `会话权限，${value.requested ? `已请求 ${permissionLabels[value.requested]}` : '已请求 未报告'}，当前生效 ${value.active ? permissionLabels[value.active] : '未报告'}` : '权限档未报告'}
      aria-haspopup={hasMenu ? 'menu' : undefined} aria-expanded={hasMenu ? expanded : undefined}
      aria-controls={hasMenu ? menuId : undefined} popoverTarget={hasMenu ? menuId : undefined} title={hint}
      onClick={event => { event.preventDefault(); setOpen(!open); }} onKeyDown={event => {
        if (event.key === 'ArrowDown' && !disabled) { event.preventDefault(); setOpen(true); }
      }}><SessionIcon name="shield" /><span>{caption}</span></button>
    {value && hasMenu && <div ref={menu} id={menuId} className="session-permission-menu" popover="auto"
      role="menu" aria-label={title} onToggle={event => { if (event.newState === 'closed') setOpen(false); }} onKeyDown={navigate}
      onBlur={event => { if (event.relatedTarget !== chip.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <div className="session-permission-heading" aria-hidden="true">{title}</div>
      {value.reason && <p className="session-permission-note">{value.reason}</p>}
      {value.available.map(profile => <button key={profile} type="button" role="menuitemradio" tabIndex={-1}
        aria-label={`${permissionLabels[profile]}${profile === value.active ? '，当前生效' : ''}`}
        aria-description={permissionDescription(profile, harness)} aria-checked={profile === value.requested} onClick={() => {
          close();
          if (!disabled) void change(profile);
        }}>
        <span>{permissionLabels[profile]}{profile === value.active && <em>当前生效</em>}<small>{permissionDescription(profile, harness)}</small></span>
        {profile === value.requested && <span aria-hidden="true">✓</span>}
      </button>)}
      {stale && <button type="button" role="menuitem" tabIndex={-1} aria-label="恢复原生默认权限"
        aria-description={nativeDescription(harness)} onClick={() => {
        close();
        if (!disabled) void change(null);
      }}>
        <span>恢复原生默认权限<small>{value.requested && `「${permissionLabels[value.requested]}」不可用。`}{nativeDescription(harness)}</small></span>
      </button>}
    </div>}
  </>;
}
