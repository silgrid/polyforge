import { useEffect, useState, useSyncExternalStore } from 'react';
import { hubNamePattern, isRecord, record } from '@polyforge/contract';
import { defaultPreferences, mergePreferences } from './shell-preferences.ts';
import type { ShellPreferences } from './shell-preferences.ts';
import { defaultRecentDays, hideRules, recentDays } from './session-filter.ts';
import { isThemeChoice } from './ui/theme.ts';
import type { ThemeChoice } from './ui/theme.ts';
import { pageFetch } from './requests/page-fetch.ts';
import type { DashboardLens } from '@polyforge/contract';
import { isDashboardLens, isDashboardTab } from './dashboard/model.ts';
import type { DashboardTab } from './dashboard/model.ts';

export type { ThemeChoice };

// The page's UI state lives on the workstation that serves it (`/api/client-state`), not in
// browser storage: the desktop app opens workstations in memory-only profiles, so anything
// kept in the browser is gone after a restart. Values load after sign-in and save shortly
// after each change; the service merges the saved keys with what other windows wrote.
export const clientStatePath = '/api/client-state';
const saveDelayMs = 300;
const maxFileTrees = 16;
const maxExpandedPaths = 128;
const maxFileTreeBytes = 32 * 1024;
/** Open file tabs per session in the files panel. */
export const maxFileTabs = 10;
const maxFileTabSessions = 16;
const maxFileTabBytes = 32 * 1024;
const maxFileTabPath = 4_096;

export type SidePanelChoice = 'jobs' | 'messages' | 'files' | 'shell' | 'debug' | 'closed';
export type FileTabs = { paths: readonly string[]; active: string };

export type ClientState = ShellPreferences & {
  /** The client's theme; `system` (the default) follows the operating system. */
  theme: ThemeChoice;
  leftSidebarWidth?: number;
  rightSidebarWidth?: number;
  contactsWidth?: number;
  /** The files panel's tree width when it shows beside the file (FileExplorer.tsx), and whether the tree is hidden there. */
  fileTreeWidth?: number;
  fileTreeHidden?: boolean;
  /** The workflow edit page's conversation column, as a share (0–1) of its two columns; unset is half. */
  workflowSessionShare?: number;
  /** The side panel each center page shows; unset follows the page's default. */
  conversationPanel?: SidePanelChoice;
  memoryPanel?: SidePanelChoice;
  workItemsPanel?: SidePanelChoice;
  workflowsPanel?: SidePanelChoice;
  dashboardPanel?: SidePanelChoice;
  /** The left rail's AIHub page (dashboard/): the AIHub it shows (a Cell's profile), its sub-page, and the lens the owner
   * picked last (unset: 运维视角 for an AIHub admin, 只看我的 for anyone else). */
  dashboardAihub?: string;
  dashboardTab?: DashboardTab;
  dashboardLens?: DashboardLens;
  /** The last panes and tabs (see `savePaneLayout`); `restorePaneLayout` checks it against the session list. */
  paneLayout?: unknown;
  /** The workspace the data views' ScopePicker last picked; it falls back to it when the current session has none. */
  dataWorkspace?: string;
  /** The 设置 page shown last, where 设置 opens next (S17); App checks it against the pages it has. */
  settingsPage?: string;
  /** Sidebar filter (see ./session-filter.ts): keywords hiding a session by name or first message, case-insensitive. */
  sessionHideRules: readonly string[];
  /** Lists the sessions the rules hide as well. */
  showFilteredSessions: boolean;
  /** Lists only sessions from the last N days; 0 lists all. */
  sessionRecentDays: number;
  /** The sidebar's 已注销的工作空间 folded: kept here so a reload keeps it; unset is unfolded. */
  deletedWorkspacesFolded?: boolean;
  /** The sidebar's polyforge card folded: kept here so a reload keeps it; unset is unfolded. */
  polyforgeFolded?: boolean;
  /** Expanded directories of the file panel per session, relative to its working directory (always open itself). */
  fileTrees: Readonly<Record<string, readonly string[]>>;
  /** Open file tabs of the file panel per session, in tab order; `active` is the shown file, '' the tree. */
  fileTabs: Readonly<Record<string, FileTabs>>;
};

export const defaultClientState: ClientState = {
  ...defaultPreferences, theme: 'system', fileTrees: {}, fileTabs: {},
  sessionHideRules: [], showFilteredSessions: false, sessionRecentDays: defaultRecentDays,
};

const panelChoices = new Set<unknown>(['jobs', 'messages', 'files', 'shell', 'debug', 'closed']);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;

/** Keeps the saved values this page understands; anything else stays at its default. */
export function decodeClientState(raw: unknown): Partial<ClientState> {
  const saved = record(raw);
  const result: Partial<ClientState> = {};
  const preferences = mergePreferences(defaultPreferences, saved);
  for (const key of Object.keys(preferences) as (keyof ShellPreferences)[]) {
    if (Object.hasOwn(saved, key)) Object.assign(result, { [key]: preferences[key] });
  }
  if (isThemeChoice(saved.theme)) result.theme = saved.theme;
  for (const key of ['leftSidebarWidth', 'rightSidebarWidth', 'contactsWidth', 'fileTreeWidth'] as const) {
    const value = saved[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) result[key] = value;
  }
  const share = saved.workflowSessionShare;
  if (typeof share === 'number' && share > 0 && share < 1) result.workflowSessionShare = share;
  for (const key of ['conversationPanel', 'memoryPanel', 'workItemsPanel', 'workflowsPanel', 'dashboardPanel'] as const) {
    if (panelChoices.has(saved[key])) result[key] = saved[key] as SidePanelChoice;
  }
  if (isRecord(saved.paneLayout)) result.paneLayout = saved.paneLayout;
  if (typeof saved.dataWorkspace === 'string' && saved.dataWorkspace.startsWith('/')) result.dataWorkspace = saved.dataWorkspace;
  if (typeof saved.dashboardAihub === 'string' && hubNamePattern.test(saved.dashboardAihub)) result.dashboardAihub = saved.dashboardAihub;
  if (isDashboardTab(saved.dashboardTab)) result.dashboardTab = saved.dashboardTab;
  if (isDashboardLens(saved.dashboardLens)) result.dashboardLens = saved.dashboardLens;
  if (typeof saved.settingsPage === 'string' && /^[a-z]{1,32}$/.test(saved.settingsPage)) result.settingsPage = saved.settingsPage;
  const rules = strings(saved.sessionHideRules);
  if (rules) result.sessionHideRules = hideRules(rules);
  if (typeof saved.showFilteredSessions === 'boolean') result.showFilteredSessions = saved.showFilteredSessions;
  if (typeof saved.fileTreeHidden === 'boolean') result.fileTreeHidden = saved.fileTreeHidden;
  if (typeof saved.deletedWorkspacesFolded === 'boolean') result.deletedWorkspacesFolded = saved.deletedWorkspacesFolded;
  if (typeof saved.polyforgeFolded === 'boolean') result.polyforgeFolded = saved.polyforgeFolded;
  const days = recentDays(saved.sessionRecentDays);
  if (days !== undefined) result.sessionRecentDays = days;
  const trees = saved.fileTrees;
  if (isRecord(trees)) {
    result.fileTrees = Object.fromEntries(Object.entries(trees).flatMap(([id, paths]) => {
      const list = strings(paths)?.filter(Boolean);
      return list ? [[id, list]] : [];
    }));
  }
  const tabs = saved.fileTabs;
  if (isRecord(tabs)) {
    result.fileTabs = Object.fromEntries(Object.entries(tabs).flatMap(([id, value]) => {
      const paths = [...new Set(strings(record(value).paths)?.filter(path => path && path.length <= maxFileTabPath))].slice(-maxFileTabs);
      if (!paths.length) return [];
      const active = record(value).active;
      return [[id, { paths, active: typeof active === 'string' && paths.includes(active) ? active : '' }]];
    }));
  }
  return result;
}

/** Records one session's expanded paths as the most recent, dropping the oldest sessions past the limits. */
export function withFileTree(trees: ClientState['fileTrees'], session: string, expanded: readonly string[]): Record<string, readonly string[]> {
  const entries = [...Object.entries(trees).filter(([key]) => key !== session), [session, expanded.slice(-maxExpandedPaths)] as const]
    .slice(-maxFileTrees);
  while (entries.length > 1 && JSON.stringify(Object.fromEntries(entries)).length > maxFileTreeBytes) entries.shift();
  return Object.fromEntries(entries);
}

/**
 * Records one session's open file tabs as the most recent, dropping the oldest sessions past the limits;
 * a session without open files is removed.
 */
export function withFileTabs(all: ClientState['fileTabs'], session: string, tabs: FileTabs): Record<string, FileTabs> {
  const paths = tabs.paths.slice(-maxFileTabs);
  const entries: [string, FileTabs][] = Object.entries(all).filter(([key]) => key !== session);
  if (paths.length) entries.push([session, { paths, active: paths.includes(tabs.active) ? tabs.active : '' }]);
  const kept = entries.slice(-maxFileTabSessions);
  while (kept.length > 1 && JSON.stringify(Object.fromEntries(kept)).length > maxFileTabBytes) kept.shift();
  return Object.fromEntries(kept);
}

function same(a: unknown, b: unknown) {
  return Object.is(a, b) || (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null &&
    JSON.stringify(a) === JSON.stringify(b));
}

type Request = (input: string, init: RequestInit) => Promise<Response>;

export class ClientStateStore {
  #values = defaultClientState;
  /** Keys changed here and not yet saved. A load keeps their local value and saves it. */
  #dirty = new Set<keyof ClientState>();
  #synced = false;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #writes = Promise.resolve();
  #listeners = new Set<() => void>();
  readonly #request: Request;

  constructor(request: Request = pageFetch) {
    this.#request = request;
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  snapshot = () => this.#values;

  update(patch: Partial<ClientState>) {
    let next: ClientState | undefined;
    for (const key of Object.keys(patch) as (keyof ClientState)[]) {
      if (same(this.#values[key], patch[key])) continue;
      next ??= { ...this.#values };
      Object.assign(next, { [key]: patch[key] });
      this.#dirty.add(key);
    }
    if (!next) return;
    this.#values = next;
    for (const listener of this.#listeners) listener();
    if (this.#synced) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => void this.flush(), saveDelayMs);
    }
  }

  /** Reads the saved state after sign-in. Resolves false when the workstation cannot provide it; nothing is saved then. */
  async load(): Promise<boolean> {
    const generation = ++this.#generation;
    this.#synced = false;
    clearTimeout(this.#timer);
    let saved: Partial<ClientState> | undefined;
    try {
      const response = await this.#request(clientStatePath, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) saved = decodeClientState(record(await response.json()).state);
    } catch { /* unavailable: keep the current values */ }
    if (generation !== this.#generation || !saved) return false;
    const next: ClientState = { ...defaultClientState, ...saved };
    for (const key of this.#dirty) Object.assign(next, { [key]: this.#values[key] });
    this.#values = next;
    this.#synced = true;
    for (const listener of this.#listeners) listener();
    if (this.#dirty.size) void this.flush();
    return true;
  }

  /** Saves what is pending and stops saving until the next successful load (sign-out, lost login). */
  detach() {
    void this.flush();
    ++this.#generation;
    this.#synced = false;
  }

  /** Sends the pending keys. `leaving` sends at once with `keepalive`, for a page that is being hidden or closed. */
  flush(leaving = false): Promise<void> {
    return this.#send(leaving).then(() => undefined);
  }

  /**
   * A change made in 设置: applied at once as `update` does, and sent at once. Resolves once the host has stored it;
   * rejects with why it has not (the page still shows the change): not sent before the saved state is known, refused
   * (400/413, never sent again), or not reached (sent again with the next save or load).
   */
  async save(patch: Partial<ClientState>): Promise<void> {
    this.update(patch);
    if (!this.#synced) throw new Error('未保存到主机：还没读到主机上的界面设置，改动只在此页面生效。');
    const status = await this.#send(false);
    if (status === undefined) {
      // Nothing was pending: these values are stored, or on their way in an earlier write.
      await this.#writes;
      if (Object.keys(patch).some(key => this.#dirty.has(key as keyof ClientState))) throw new Error('未能保存到主机，下次改动时会再试。');
      return;
    }
    if (status >= 200 && status < 300) return;
    if (status === 400 || status === 413) throw new Error(`主机拒绝保存（HTTP ${status}），改动只在此页面生效。`);
    throw new Error(status ? `未能保存到主机（HTTP ${status}），下次改动时会再试。` : '未能连到主机保存，下次改动时会再试。');
  }

  /**
   * A change of 设置 that shows only once the host has stored it. Rejects with why it has not: then the page keeps what
   * the host holds, and the change is not sent again.
   */
  async saveFirst(patch: Partial<ClientState>): Promise<void> {
    if (!this.#synced) throw new Error('没有保存：还没读到主机上的界面设置。');
    const generation = this.#generation;
    const sent = this.#writes.then(() => this.#patch(JSON.stringify(patch), false));
    this.#writes = sent.then(() => undefined);
    const status = await sent;
    if (status < 200 || status >= 300) throw new Error(status ? `没有保存：主机答复 HTTP ${status}，请再试一次。` : '没有保存：连不上主机，请再试一次。');
    // A load since then has read the host's own values, perhaps another host's.
    if (generation !== this.#generation) return;
    this.#values = { ...this.#values, ...patch };
    for (const listener of this.#listeners) listener();
  }

  /** The host's status for one write; 0 when it was not reached. */
  async #patch(body: string, leaving: boolean): Promise<number> {
    try {
      return (await this.#request(clientStatePath, {
        method: 'PATCH', credentials: 'same-origin', redirect: 'error', keepalive: leaving,
        headers: { 'content-type': 'application/json' }, body,
      })).status;
    } catch { return 0; }
  }

  /** Sends the pending keys; resolves with the host's status (0: not reached), undefined when nothing was sent. */
  #send(leaving: boolean): Promise<number | undefined> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#synced || !this.#dirty.size) return this.#writes.then(() => undefined);
    const keys = [...this.#dirty];
    this.#dirty.clear();
    const body = JSON.stringify(Object.fromEntries(keys.map(key => [key, this.#values[key] ?? null])));
    const send = async () => {
      const status = await this.#patch(body, leaving);
      // A refused value (400/413) would fail again; any other failure is retried with the next save or load.
      if (!((status >= 200 && status < 300) || status === 400 || status === 413)) for (const key of keys) this.#dirty.add(key);
      return status;
    };
    // Writes go out in order, so a later value of a key cannot be overtaken by an earlier one.
    // A page being hidden cannot wait for an earlier write to finish.
    const sent = leaving ? send() : this.#writes.then(send);
    this.#writes = this.#writes.then(() => sent).then(() => undefined);
    return sent;
  }
}

/** One store per page, saved when the page is hidden or closed. */
export function useClientState() {
  const [store] = useState(() => new ClientStateStore());
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  useEffect(() => {
    const leave = () => { void store.flush(true); };
    const hidden = () => { if (document.visibilityState === 'hidden') leave(); };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hidden);
      void store.flush();
    };
  }, [store]);
  return [state, store] as const;
}
