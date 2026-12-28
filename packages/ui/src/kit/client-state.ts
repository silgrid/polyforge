import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { hubNamePattern, isRecord, record } from '@polyforge/contract';
import { defaultPreferences, mergePreferences } from './shell-preferences.ts';
import type { ShellPreferences } from './shell-preferences.ts';
import { defaultRecentDays, hideRules, recentDays } from './session-filter.ts';
import { isThemeChoice } from './ui/theme.ts';
import type { ThemeChoice } from './ui/theme.ts';
import { pageFetch } from './requests/page-fetch.ts';
import type { DashboardLens } from '@polyforge/contract';

export type { ThemeChoice };

// Not browser storage: the desktop app opens workstations in memory-only profiles.
export const clientStatePath = '/api/client-state';
const saveDelayMs = 300;
const maxFileTrees = 16;
const maxExpandedPaths = 128;
const maxFileTreeBytes = 32 * 1024;
export const maxFileTabs = 10;
const maxFileTabSessions = 16;
const maxFileTabBytes = 32 * 1024;
const maxFileTabPath = 4_096;

export type DashboardTab = 'overview' | 'active' | 'pools' | 'agents' | 'projects' | 'models';
export const isDashboardTab = (value: unknown): value is DashboardTab =>
  value === 'overview' || value === 'active' || value === 'pools' || value === 'agents' || value === 'projects' || value === 'models';
export const isDashboardLens = (value: unknown): value is DashboardLens => value === 'ops' || value === 'mine';

export type SidePanelChoice = 'jobs' | 'messages' | 'files' | 'shell' | 'debug' | 'closed';
export type FileTabs = { paths: readonly string[]; active: string };

export type ClientState = ShellPreferences & {
  theme: ThemeChoice;
  leftSidebarWidth?: number;
  rightSidebarWidth?: number;
  contactsWidth?: number;
  fileTreeWidth?: number;
  fileTreeHidden?: boolean;
  workflowSessionShare?: number;
  conversationPanel?: SidePanelChoice;
  memoryPanel?: SidePanelChoice;
  workItemsPanel?: SidePanelChoice;
  workflowsPanel?: SidePanelChoice;
  dashboardPanel?: SidePanelChoice;
  dashboardAihub?: string;
  dashboardTab?: DashboardTab;
  dashboardLens?: DashboardLens;
  paneLayout?: unknown;
  dataWorkspace?: string;
  settingsPage?: string;
  sessionHideRules: readonly string[];
  showFilteredSessions: boolean;
  sessionRecentDays: number;
  deletedWorkspacesFolded?: boolean;
  polyforgeFolded?: boolean;
  fileTrees: Readonly<Record<string, readonly string[]>>;
  fileTabs: Readonly<Record<string, FileTabs>>;
};

export const defaultClientState: ClientState = {
  ...defaultPreferences, theme: 'system', fileTrees: {}, fileTabs: {},
  sessionHideRules: [], showFilteredSessions: false, sessionRecentDays: defaultRecentDays,
};

const panelChoices = new Set<unknown>(['jobs', 'messages', 'files', 'shell', 'debug', 'closed']);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;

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

export function withFileTree(trees: ClientState['fileTrees'], session: string, expanded: readonly string[]): Record<string, readonly string[]> {
  const entries = [...Object.entries(trees).filter(([key]) => key !== session), [session, expanded.slice(-maxExpandedPaths)] as const]
    .slice(-maxFileTrees);
  while (entries.length > 1 && JSON.stringify(Object.fromEntries(entries)).length > maxFileTreeBytes) entries.shift();
  return Object.fromEntries(entries);
}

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
    } catch {}
    if (generation !== this.#generation || !saved) return false;
    const next: ClientState = { ...defaultClientState, ...saved };
    for (const key of this.#dirty) Object.assign(next, { [key]: this.#values[key] });
    this.#values = next;
    this.#synced = true;
    for (const listener of this.#listeners) listener();
    if (this.#dirty.size) void this.flush();
    return true;
  }

  detach() {
    void this.flush();
    ++this.#generation;
    this.#synced = false;
  }

  flush(leaving = false): Promise<void> {
    return this.#send(leaving).then(() => undefined);
  }

  async save(patch: Partial<ClientState>): Promise<void> {
    this.update(patch);
    if (!this.#synced) throw new Error('未保存到主机：还没读到主机上的界面设置，改动只在此页面生效。');
    const status = await this.#send(false);
    if (status === undefined) {
      await this.#writes;
      if (Object.keys(patch).some(key => this.#dirty.has(key as keyof ClientState))) throw new Error('未能保存到主机，下次改动时会再试。');
      return;
    }
    if (status >= 200 && status < 300) return;
    if (status === 400 || status === 413) throw new Error(`主机拒绝保存（HTTP ${status}），改动只在此页面生效。`);
    throw new Error(status ? `未能保存到主机（HTTP ${status}），下次改动时会再试。` : '未能连到主机保存，下次改动时会再试。');
  }

  async saveFirst(patch: Partial<ClientState>): Promise<void> {
    if (!this.#synced) throw new Error('没有保存：还没读到主机上的界面设置。');
    const generation = this.#generation;
    const sent = this.#writes.then(() => this.#patch(JSON.stringify(patch), false));
    this.#writes = sent.then(() => undefined);
    const status = await sent;
    if (status < 200 || status >= 300) throw new Error(status ? `没有保存：主机答复 HTTP ${status}，请再试一次。` : '没有保存：连不上主机，请再试一次。');
    if (generation !== this.#generation) return;
    this.#values = { ...this.#values, ...patch };
    for (const listener of this.#listeners) listener();
  }

  async #patch(body: string, leaving: boolean): Promise<number> {
    try {
      return (await this.#request(clientStatePath, {
        method: 'PATCH', credentials: 'same-origin', redirect: 'error', keepalive: leaving,
        headers: { 'content-type': 'application/json' }, body,
      })).status;
    } catch { return 0; }
  }

  #send(leaving: boolean): Promise<number | undefined> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#synced || !this.#dirty.size) return this.#writes.then(() => undefined);
    const keys = [...this.#dirty];
    this.#dirty.clear();
    const body = JSON.stringify(Object.fromEntries(keys.map(key => [key, this.#values[key] ?? null])));
    const send = async () => {
      const status = await this.#patch(body, leaving);
      if (!((status >= 200 && status < 300) || status === 400 || status === 413)) for (const key of keys) this.#dirty.add(key);
      return status;
    };
    // In order, so an earlier value cannot overtake a later one; a page being hidden cannot wait.
    const sent = leaving ? send() : this.#writes.then(send);
    this.#writes = this.#writes.then(() => sent).then(() => undefined);
    return sent;
  }
}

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

type PageState = { state: ClientState; store: ClientStateStore; settled: boolean };
export const PageStateContext = createContext<PageState | undefined>(undefined);
export const usePageState = () => useContext(PageStateContext)!;
