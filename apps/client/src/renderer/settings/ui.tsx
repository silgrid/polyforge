import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { errorText } from '../../shared/contract.ts';
import { formatBytes } from '../format.ts';
import { Button } from '../ui/Button.tsx';
import { ErrorDetail, failureDetail } from '../ui/ErrorDetail.tsx';
import { settingsScopeText } from './terms.ts';
import type { SettingsScope } from './terms.ts';

/*
 * 设置's shared parts (dev.30 SETFRAME; layout rules: dev30 settings-inventory §1.3, its interface.md in the lane).
 *
 * A page: PageHead (19/500, the object's name and its status badge), then Sections (15/600, 24px above and a rule), each
 * a run of Rows: 「label | control」, the controls' left edges on one line, no lines between rows; a row's help sits under
 * it across the whole row (12px, grey, one line), anything longer folds into LearnMore. A page's own read shows once,
 * atop it (ReadState); its destructive actions sit in the DangerZone at its end. Boxes are of two kinds only: a card
 * (.pf-settings-card: one object of a list) and a panel (.pf-settings-panel: a flow in progress). Errors are the one
 * class .pf-settings-error, under the row that caused them.
 *
 * Buttons (inventory §3.2):
 * 1. At most one primary a screen, for the one step this page is for; closing 设置 is ×/Esc, never a primary.
 * 2. A destructive action's entry is a small secondary button (or in a row's 「⋯」), in the DangerZone or at its block's
 *    end on a line of its own, never beside an everyday button; red is only the confirm dialog's confirm key. Every
 *    删除 / 移除 asks first; a switch or a check applies at once.
 * 3. A button sits by what it acts on: a row's at the row's right, a section's at its head's right, a page's at the
 *    page head's right. A global action (sign this browser out, refresh everything) is in no section.
 * 4. A button says verb + object; two buttons of one name doing different things get different names.
 * 5. Peers show which one leads. Refreshing is always 「刷新」 at its section head's right and reads that section again.
 * Feedback: a saved value shows its row's ✓ (inline.tsx); an action's result is one sentence under its button. There
 * is no footer line and no 「完成」.
 */

const icons = {
  settings: 'M2 4h12M2 8h12m-12 4h12M6 2.5v3m4 1v3m-5 1v3',
  key: 'M9.5 2.4a3.2 3.2 0 0 0-3 4.2l-4.4 4.5v2.6h2.6l.7-1.3h1.3v-1.2l2-2A3.3 3.3 0 1 0 9.5 2.4Z',
  computer: 'M2 2.8h12v8.1H2zM8 11v2.2m-3 0h6',
  flow: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  grid: 'M2.2 2.2h4.3v4.3H2.2zm7.3 0h4.3v4.3H9.5zm-7.3 7.3h4.3v4.3H2.2zm7.3 0h4.3v4.3H9.5z',
  close: 'm3.5 3.5 9 9m0-9-9 9',
  moon: 'M13.8 9.4A5.9 5.9 0 1 1 6.7 2.2a5.1 5.1 0 0 0 7.1 7.2Z',
  terminal: 'M1.8 3.2h12.4v9.6H1.8zM4.2 5.6 6.6 8l-2.4 2.4M8 10.4h3.2',
  spark: 'M8 1.6 9.8 6l4.6 2-4.6 2L8 14.4 6.2 10 1.6 8l4.6-2Z',
  plus: 'M8 2.5v11M2.5 8h11',
  refresh: 'M13.3 6.4a5.5 5.5 0 1 0-.7 4.4m.7-7.4v3.2H10',
  // pi-web's ↺ (GeneralSettings.tsx 设置 slider reset), scaled to 16.
  reset: 'M2 8a6 6 0 1 0 6-6 6.5 6.5 0 0 0-4.5 1.8L2 5.3M2 2v3.3h3.3',
  link: 'm10 10 3.2-3.2a2.4 2.4 0 0 0-3.4-3.4L7.2 6m-1.3 0L2.7 9.2a2.4 2.4 0 0 0 3.4 3.4L8.8 10m-2.5-.3 3.3-3.3',
  chevron: 'm3.5 6 4.5 4 4.5-4',
  arrow: 'M1.5 8h12.8m-4-4 4 4-4 4',
  back: 'M14.5 8H1.7m4-4-4 4 4 4',
  download: 'M8 2v8.5m-3.5-3.5L8 10.5 11.5 7M2.5 13.5h11',
  folder: 'M1.8 4.3c0-.7.5-1.2 1.2-1.2h3.1l1.5 1.6H13c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2Z',
  check: 'm3.2 8.3 3 3 6.6-6.6',
  clock: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2Zm0 2.8V8l2.2 1.5',
  person: 'M8 2.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2ZM2.8 13.6c.5-2.6 2.6-4.2 5.2-4.2s4.7 1.6 5.2 4.2',
  phone: 'M4.8 1.8h6.4c.4 0 .7.3.7.7v11c0 .4-.3.7-.7.7H4.8c-.4 0-.7-.3-.7-.7v-11c0-.4.3-.7.7-.7Zm2.4 10.4h1.6',
  globe: 'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM1.8 8h12.4M8 1.8c1.7 1.7 2.5 3.8 2.5 6.2s-.8 4.5-2.5 6.2C6.3 12.5 5.5 10.4 5.5 8s.8-4.5 2.5-6.2Z',
  code: 'M5.5 4.5 2 8l3.5 3.5m5-7L14 8l-3.5 3.5M9.2 3 6.8 13',
  // A bug: 调试 (debug/DebugPanel.tsx).
  bug: 'M5.5 6.6a2.5 2.5 0 0 1 5 0v3.6a2.5 2.5 0 0 1-5 0ZM5.5 8.4H2.8m10.4 0h-2.7m-5 2.4-2 1.5m7-1.5 2 1.5M5.7 5.4 3.9 4m6.4 1.4L12.1 4M6.6 4.3 5.9 2.6m3.5 1.7.7-1.7',
  // Two figures: 子代理 (agents a session starts).
  agents: 'M5.6 3.2a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm5.4 1.2a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2ZM1.8 12.8c.4-2.2 1.9-3.6 3.8-3.6s3.4 1.4 3.8 3.6m.9-3.4c1.9-.4 3.6.8 4 3.4',
} as const;

export type IconName = keyof typeof icons;

export function Icon({ name }: { name: IconName }) {
  return <svg className="pf-settings-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

/** Settings uses the client's one button; pass an icon as <Icon name=…/>. */
export { Button };

export type BadgeTone = 'blue' | 'green' | 'amber' | 'red';
/** A short state beside a title or a row: 运行中, 已停止 … `tone` omitted reads neutral. */
export function StatusBadge({ label, tone }: { label: ReactNode; tone?: BadgeTone }) {
  return <span className="pf-settings-badge" data-tone={tone}>{label}</span>;
}

/**
 * The title a phone's 设置 shows in its head for the page around (SettingsView): a PageHead of that title leaves its
 * title out rather than say it twice. Undefined on a desktop.
 */
const frameTitle = createContext<string | undefined>(undefined);
export const FrameTitle = ({ value, children }: { value?: string; children: ReactNode }) =>
  <frameTitle.Provider value={value}>{children}</frameTitle.Provider>;

/**
 * A phone's head keeps the page's actions (「刷新」) at its right (polyforge#318, UI audit ST-B1: no row of its own under
 * the page's description): PageHead puts them there while the head says its title.
 */
const frameActions = createContext<HTMLElement | null>(null);
export const FrameActions = ({ value, children }: { value: HTMLElement | null; children: ReactNode }) =>
  <frameActions.Provider value={value}>{children}</frameActions.Provider>;

/**
 * Where the page around writes unless a section says otherwise (nav.tsx's `scope`; owner 12-06, UI-COPY A22): its
 * PageHead says it once beside the title, and a section's head says its own only where it differs.
 */
const pageScope = createContext<SettingsScope | undefined>(undefined);
export const PageScope = ({ value, children }: { value?: SettingsScope; children: ReactNode }) =>
  <pageScope.Provider value={value}>{children}</pageScope.Provider>;

/**
 * A page that lists objects beside the one it shows (Harness, AIHub › 连接 and 项目, 工作空间, 能力档) on a phone (SettingsView,
 * dev.31 PHONESET): its list, or one object on the whole screen a level deeper, the object's name in the head over its
 * path (设置 › Harness). A desktop shows the two side by side: both flags are false there and `open` does nothing.
 */
export type DetailLevel = {
  /** A phone shows the page's list: the object's part hides. */
  list: boolean;
  /** A phone shows the object: the list, and the page's own head, hide. */
  detail: boolean;
  /** A row of the list was picked: a phone goes in to its object. */
  open: () => void;
  /** The object is gone (deleted, removed): a phone goes back to the list. */
  close: () => void;
};
/** What the frame gives the page shown: its level, and where the page names the object it shows (undefined: none). */
export type DetailFrame = DetailLevel & { name: (title: string | undefined) => void };
const desktopLevel: DetailFrame = { list: false, detail: false, open: () => {}, close: () => {}, name: () => {} };
const detailFrame = createContext<DetailFrame>(desktopLevel);
export const DetailFrameProvider = ({ value, children }: { value: DetailFrame; children: ReactNode }) =>
  <detailFrame.Provider value={value}>{children}</detailFrame.Provider>;

/**
 * The level a page that lists objects shows, `title` the name of the object it shows (the head's title a level deeper;
 * undefined while it shows none: a phone then stays on the list). A part of the page that is neither list nor object
 * reads the level with useSettingsLevel.
 */
export function useDetailLevel(title: string | undefined): DetailLevel {
  const level = useContext(detailFrame);
  const { name } = level;
  useLayoutEffect(() => {
    name(title);
    return () => name(undefined);
  }, [name, title]);
  return level;
}

/** The level of the page around, for a part that names no object (useDetailLevel names it). */
export const useSettingsLevel = (): DetailLevel => useContext(detailFrame);

/**
 * A page's (or an object's) title: its name, its state badge, one line under it at most, and its page-wide actions. On
 * a phone, a title its head already shows is left out (its badge, line and actions stay).
 */
export function PageHead({ title, badge, description, actions, object }: {
  title: string; badge?: { label: ReactNode; tone?: BadgeTone }; description?: string; actions?: ReactNode;
  /** The head of an object the page lists (a workspace, an AIHub): it says where the page writes only on a phone's
   * object level, where the page's own head is a level up. */
  object?: boolean;
}) {
  const shown = useContext(frameTitle) !== title;
  const head = useContext(frameActions);
  const inHead = !shown && head ? createPortal(actions && <div className="pf-settings-actions">{actions}</div>, head) : undefined;
  const scope = useContext(pageScope);
  const { detail } = useContext(detailFrame);
  // Said once, unless the title says it already (此主机).
  const where = scope && (object ? detail : !detail) && settingsScopeText(scope) !== title ? settingsScopeText(scope) : undefined;
  if (!shown && !badge && !description && (!actions || inHead) && !where) return inHead ?? null;
  return <header className="pf-settings-page-head">
    <div>{shown ? <h2 tabIndex={-1}>{title}{badge && <StatusBadge {...badge} />}</h2> : badge && <StatusBadge {...badge} />}
      {where && <small className="pf-settings-scope-tag pf-settings-page-scope">{where}</small>}
      {description && <p>{description}</p>}</div>
    {inHead ?? (actions && <div className="pf-settings-actions">{actions}</div>)}
  </header>;
}

/** Where a section's values are written, beside its title where it is not the page's (owner Q5, 12-06): one of the four of terms.ts. */
export function ScopeTag({ scope }: { scope: SettingsScope }) {
  return <small className="pf-settings-scope-tag">{settingsScopeText(scope)}</small>;
}

const samePlace = (scope: SettingsScope, page: SettingsScope | undefined) => page !== undefined && settingsScopeText(scope) === settingsScopeText(page);

/** A section's head without a section around it; prefer Section. */
export function SectionHead({ title, scope, actions, id }: { title: string; scope?: SettingsScope; actions?: ReactNode; id?: string }) {
  const page = useContext(pageScope);
  return <div className="pf-settings-section-head">
    <h3 id={id}>{title}</h3>{scope && !samePlace(scope, page) && <ScopeTag scope={scope} />}
    {actions && <div className="pf-settings-actions">{actions}</div>}
  </div>;
}

/**
 * A titled part of a page: its title (15/600, with a rule and 24px above unless it opens the page), where it writes
 * (`scope`), and its own actions at the head's right (「刷新」 reads this section again). `id` names it for
 * openSettings(page, { section }): the dialog scrolls it into view once it shows.
 */
export function Section({ title, scope, actions, id, className, children }: {
  title: string; scope?: SettingsScope; actions?: ReactNode; id?: string; className?: string; children: ReactNode;
}) {
  const titleId = useId();
  return <section className={className ? `pf-settings-group ${className}` : 'pf-settings-group'} aria-labelledby={titleId}
    data-settings-section={id}>
    <SectionHead id={titleId} title={title} scope={scope} actions={actions} />
    {children}
  </section>;
}

/**
 * The one kind of row: its label on the left (one column wide on every row), its control on the right, the controls'
 * left edges in line; `help` under the row across its width. `htmlFor` ties the label to a control that has no label
 * of its own. A row's write error goes under its control (the control's own, or `error`).
 */
export function Row({ label, help, htmlFor, error, children, className }: {
  label: ReactNode; help?: ReactNode; htmlFor?: string; error?: string; children?: ReactNode; className?: string;
}) {
  return <div className={className ? `pf-settings-row ${className}` : 'pf-settings-row'}>
    {htmlFor ? <label className="pf-settings-row-label" htmlFor={htmlFor}>{label}</label> : <span className="pf-settings-row-label">{label}</span>}
    <span className="pf-settings-row-control">{children}{error && <span className="pf-settings-error" role="alert">{error}</span>}</span>
    {help && <Help>{help}</Help>}
  </div>;
}

/** A row's or a section's help: 12px grey, one line (≤40 字); longer goes into LearnMore. */
export function Help({ children }: { children: ReactNode }) {
  return <small className="pf-settings-help">{children}</small>;
}

/** 「了解更多」: commands, paths, versions and internal names a help line leaves out, folded until asked for. */
export function LearnMore({ children, summary = '了解更多' }: { children: ReactNode; summary?: string }) {
  return <details className="pf-settings-learn-more"><summary>{summary}</summary><div>{children}</div></details>;
}

/**
 * A read's state, the one way every page shows it (CU5): 「正在读取…」 while it runs; a failure in one sentence, the
 * host's words under 「详情」, and 「重试」 when it can be read again. Nothing once read.
 */
export function ReadState({ loading, error, detail, onRetry, what = '' }: {
  loading?: boolean; error?: string; detail?: string; onRetry?: () => void; what?: string;
}) {
  if (loading) return <p className="pf-settings-read-state pf-settings-muted" role="status">正在读取{what}…</p>;
  if (!error) return null;
  return <div className="pf-settings-read-state">
    <ErrorDetail className="pf-settings-error" detail={detail}>{error}</ErrorDetail>
    {onRetry && <Button size="small" onClick={onRetry}>重试</Button>}
  </div>;
}

/** One notice atop a page; `tone` error reads red and is announced (`role`, alert for an error, else note). */
export type PageNotice = { id: string; tone?: 'error' | 'note'; role?: 'alert' | 'note' | 'status'; content: ReactNode };

/**
 * The page's one notice place (rule 7): the first notice shows, the rest fold into 「另有 N 条」. Notices that are
 * undefined are left out, so a page lists every notice it may have.
 */
export function PageNotices({ notices }: { notices: readonly (PageNotice | false | undefined | null)[] }) {
  const shown = notices.filter((notice): notice is PageNotice => Boolean(notice));
  const [open, setOpen] = useState(false);
  if (!shown.length) return null;
  const [first, ...rest] = shown;
  const notice = (item: PageNotice) => <div key={item.id} className="pf-settings-notice" data-tone={item.tone}
    role={item.role ?? (item.tone === 'error' ? 'alert' : 'note')}>{item.content}</div>;
  return <div className="pf-settings-notices">
    {notice(first)}
    {rest.length > 0 && (open ? rest.map(notice) : <button type="button" className="pf-settings-more" onClick={() => setOpen(true)}>
      另有 {rest.length} 条</button>)}
  </div>;
}

/**
 * 「危险操作」 at a page's end: each row a small secondary button with one line on what it loses. The confirm dialog
 * (ui ConfirmDialog with `danger`) carries the red key, at most 3 points of ≤25 字.
 */
export function DangerZone({ children, title = '危险操作' }: { children: ReactNode; title?: string }) {
  return <Section title={title} className="pf-settings-danger-zone">{children}</Section>;
}

/** What a download has so far: bytes received, and the whole when the server said it. */
export type Download = { received: number; total?: number };

/** A download's bar: filled to received / total, sliding while the total is unknown. */
export function DownloadBar({ download }: { download?: Download }) {
  const share = download?.total ? download.received / download.total : undefined;
  return <div className="pf-settings-download-bar" role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={share === undefined ? undefined : Math.round(100 * share)} style={{ '--progress': share ?? 0 } as CSSProperties}
    data-indeterminate={share === undefined || undefined} />;
}

/**
 * The line of a tool's install while it runs, by its step (resolve, download, verify, extract, check): `verified` is
 * what the verify step checks (「校验和」); undefined for a step that is not one of the five.
 */
export function installStepText(name: string, job: { step?: string; version?: string; download?: Download }, verified: string) {
  const tool = `${name}${job.version ? ` ${job.version}` : ''}`;
  switch (job.step) {
    case 'resolve': return `正在查询 ${name} 的最新版本…`;
    case 'download': return `正在下载 ${tool}${job.download
      ? `：${formatBytes(job.download.received)}${job.download.total ? ` / ${formatBytes(job.download.total)}` : ''}` : '…'}`;
    case 'verify': return `正在核对 ${tool} 的${verified}…`;
    case 'extract': return `正在解压 ${tool}…`;
    case 'check': return `正在检查 ${tool}…`;
    default: return undefined;
  }
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="pf-settings-empty">{children}</p>;
}

/** A tab of a page (PageTabs): its name, and the sections it holds (openSettings(page, { section }) opens its tab). */
export type PageTab<T extends string> = { id: T; label: string; sections?: readonly string[] };

/** The tab shown: the one holding `section` when 设置 opened at one, else the first. */
export function usePageTab<T extends string>(tabs: readonly PageTab<T>[], section?: string) {
  return useState<T>(() => tabs.find(tab => section !== undefined && tab.sections?.includes(section))?.id ?? tabs[0].id);
}

/**
 * A page's tabs (owner 12-05: a page with much on it splits into tabs): above its details, each showing a part of it
 * (its panel: `hidden` on the others). A phone shows every part in one run, so a page leaves them out there.
 */
export function PageTabs<T extends string>({ label, tabs, value, onChange }: {
  label: string; tabs: readonly PageTab<T>[]; value: T; onChange: (tab: T) => void;
}) {
  return <div className="pf-settings-tabs" role="tablist" aria-label={label}>
    {tabs.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={tab.id === value} onClick={() => onChange(tab.id)}>
      {tab.label}</button>)}
  </div>;
}

export const choices = (entries: readonly (readonly [string, string])[]) => entries.map(([value, label]) => ({ value, label }));

/** pf's or the host's own words a refusal carries, for ErrorDetail's `detail` (the client's one reader of them). */
export { failureDetail };

/**
 * A page's one-off actions (CM10): one runs at a time (a second is ignored while one runs), `current` names the one in
 * progress, a failure keeps its sentence, the host's detail and which action failed; `done` is the result sentence the
 * last finished action left (shown under its button, C2-A). run(work) is the unnamed action.
 */
export function useSettingsAction<A extends string = string>() {
  const running = useRef(false);
  const [current, setCurrent] = useState<A | ''>();
  const [failure, setFailure] = useState<{ action: A | ''; error: string; detail: string }>();
  const [done, setDone] = useState<{ action: A | ''; text: string }>();

  async function run(...args: [work: () => void | Promise<void>] | [action: A, work: () => void | Promise<void>, done?: string]) {
    const [action, work, text] = args.length === 1 ? ['' as const, args[0], undefined] : args;
    if (running.current) return false;
    running.current = true;
    setCurrent(action);
    setFailure(undefined);
    setDone(undefined);
    try {
      await work();
      if (text) setDone({ action, text });
      return true;
    } catch (caught) {
      setFailure({ action, error: errorText(caught), detail: failureDetail(caught) });
      return false;
    } finally {
      running.current = false;
      setCurrent(undefined);
    }
  }

  return {
    /** Any action is running. */
    pending: current !== undefined,
    /** The running action ('' for an unnamed one). */
    current,
    /** Whether `action` is the one running. */
    busy: (action: A) => current === action,
    error: failure?.error ?? '',
    detail: failure?.detail ?? '',
    /** The action whose failure `error` is. */
    failed: failure?.action,
    /** The result sentence of the action that finished last, and which one. */
    done: done?.text ?? '',
    doneAction: done?.action,
    run,
    clearError: () => setFailure(undefined),
  };
}
