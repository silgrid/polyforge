import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { hubNamePattern, isRecord, record } from '@polyforge/contract';
import { defaultPreferences, mergePreferences } from './shell-preferences.ts';
import type { ShellPreferences } from './shell-preferences.ts';
import { defaultRecentDays, hideRules, recentDays } from './session-filter.ts';
import { isThemeChoice } from './ui/theme.ts';
import type { ThemeChoice } from './ui/theme.ts';
import { pageFetch } from './requests/page-fetch.ts';

export type { ThemeChoice };

// Not browser storage: the desktop app opens workstations in memory-only profiles.
export const clientStatePath = '/api/client-state';
const saveDelayMs = 300;
const maxExpandedPaths = 128;
export const maxFileTabs = 10;

export type DashboardTab = 'overview' | 'tickets' | 'tasks' | 'agents' | 'links' | 'team' | 'usage';
export type DashboardRange = 'today' | '7d' | '30d';
export type DashboardScope = 'mine' | 'team';

export const isDashboardTab = (value: unknown): value is DashboardTab =>
  value === 'overview' || value === 'tickets' || value === 'tasks' || value === 'agents'
  || value === 'links' || value === 'team' || value === 'usage';
export const isDashboardRange = (value: unknown): value is DashboardRange =>
  value === 'today' || value === '7d' || value === '30d';
export const isDashboardScope = (value: unknown): value is DashboardScope =>
  value === 'mine' || value === 'team';

export type SidePanelChoice = 'jobs' | 'queue' | 'messages' | 'files' | 'debug' | 'closed';
export type LibraryFoldKey = 'skillsInstalledFolded' | 'agentsInstalledFolded' | 'workflowsInstalledFolded' | 'automationsInstalledFolded';
export type FileTabs = { paths: readonly string[]; active: string };

export type ClientState = ShellPreferences & {
  theme: ThemeChoice;
  leftSidebarWidth?: number;
  rightSidebarWidth?: number;
  contactsWidth?: number;
  fileTreeWidth?: number;
  fileTreeHidden?: boolean;
  workflowSessionShare?: number;
  terminalShare?: number;
  phoneTerminalShare?: number;
  conversationPanel?: SidePanelChoice;
  memoryPanel?: SidePanelChoice;
  workItemsPanel?: SidePanelChoice;
  workflowsPanel?: SidePanelChoice;
  dashboardPanel?: SidePanelChoice;
  agentsPanel?: SidePanelChoice;
  skillsPanel?: SidePanelChoice;
  automationsPanel?: SidePanelChoice;
  dashboardAihub?: string;
  dashboardTab?: DashboardTab;
  dashboardRange?: DashboardRange;
  dashboardScope?: DashboardScope;
  paneLayout?: unknown;
  dataWorkspace?: string;
  settingsPage?: string;
  sessionHideRules: readonly string[];
  showFilteredSessions: boolean;
  sessionRecentDays: number;
  deletedWorkspacesFolded?: boolean;
  abilitiesFolded?: boolean;
  agentsFolded?: boolean;
  skillsInstalledFolded?: boolean;
  agentsInstalledFolded?: boolean;
  workflowsInstalledFolded?: boolean;
  automationsInstalledFolded?: boolean;
  automationFailedSeen?: Readonly<Record<string, string>>;
  fileTrees: readonly string[];
  fileTabs: FileTabs;
};

export const defaultClientState: ClientState = {
  ...defaultPreferences, theme: 'system', fileTrees: [], fileTabs: { paths: [], active: '' },
  sessionHideRules: [], showFilteredSessions: false, sessionRecentDays: defaultRecentDays,
};

const panelChoices = new Set<unknown>(['jobs', 'queue', 'messages', 'files', 'debug', 'closed']);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;

function seenMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.trim() && typeof item === 'string' && item.trim()) result[key] = item;
  }
  return Object.keys(result).length ? result : undefined;
}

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
  for (const key of ['workflowSessionShare', 'terminalShare', 'phoneTerminalShare'] as const) {
    const share = saved[key];
    if (typeof share === 'number' && share > 0 && share < 1) result[key] = share;
  }
  for (const key of ['conversationPanel', 'memoryPanel', 'workItemsPanel', 'workflowsPanel', 'dashboardPanel', 'agentsPanel', 'skillsPanel', 'automationsPanel'] as const) {
    if (panelChoices.has(saved[key])) result[key] = saved[key] as SidePanelChoice;
  }
  if (isRecord(saved.paneLayout)) result.paneLayout = saved.paneLayout;
  if (typeof saved.dataWorkspace === 'string' && saved.dataWorkspace.startsWith('/')) result.dataWorkspace = saved.dataWorkspace;
  if (typeof saved.dashboardAihub === 'string' && hubNamePattern.test(saved.dashboardAihub)) result.dashboardAihub = saved.dashboardAihub;
  if (isDashboardTab(saved.dashboardTab)) result.dashboardTab = saved.dashboardTab;
  if (isDashboardRange(saved.dashboardRange)) result.dashboardRange = saved.dashboardRange;
  if (isDashboardScope(saved.dashboardScope)) result.dashboardScope = saved.dashboardScope;
  if (typeof saved.settingsPage === 'string' && /^[a-z]{1,32}$/.test(saved.settingsPage)) result.settingsPage = saved.settingsPage;
  const rules = strings(saved.sessionHideRules);
  if (rules) result.sessionHideRules = hideRules(rules);
  if (typeof saved.showFilteredSessions === 'boolean') result.showFilteredSessions = saved.showFilteredSessions;
  if (typeof saved.fileTreeHidden === 'boolean') result.fileTreeHidden = saved.fileTreeHidden;
  if (typeof saved.deletedWorkspacesFolded === 'boolean') result.deletedWorkspacesFolded = saved.deletedWorkspacesFolded;
  if (typeof saved.abilitiesFolded === 'boolean') result.abilitiesFolded = saved.abilitiesFolded;
  if (typeof saved.agentsFolded === 'boolean') result.agentsFolded = saved.agentsFolded;
  for (const key of ['skillsInstalledFolded', 'agentsInstalledFolded', 'workflowsInstalledFolded', 'automationsInstalledFolded'] as const) {
    if (typeof saved[key] === 'boolean') result[key] = saved[key];
  }
  const seen = seenMap(saved.automationFailedSeen);
  if (seen) result.automationFailedSeen = seen;
  const days = recentDays(saved.sessionRecentDays);
  if (days !== undefined) result.sessionRecentDays = days;
  const folders = strings(saved.fileTrees);
  if (folders) result.fileTrees = folders;
  const { paths, active } = record(saved.fileTabs);
  const files = strings(paths);
  if (files) result.fileTabs = { paths: files, active: typeof active === 'string' ? active : '' };
  return result;
}

export const withFileTree = (expanded: readonly string[]) => expanded.slice(-maxExpandedPaths);

function same(a: unknown, b: unknown) {
  return Object.is(a, b) || (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null &&
    JSON.stringify(a) === JSON.stringify(b));
}

type Request = (input: string, init: RequestInit) => Promise<Response>;

export class ClientStateStore {
  #values = defaultClientState;
  #dirty = new Set<keyof ClientState>();
  #pendingSeen = new Map<string, string>();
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
      if (key === 'automationFailedSeen') this.#trackSeen(this.#values.automationFailedSeen, patch.automationFailedSeen);
    }
    if (!next) return;
    this.#values = next;
    for (const listener of this.#listeners) listener();
    if (this.#synced) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => void this.flush(), saveDelayMs);
    }
  }

  async #read(): Promise<Partial<ClientState> | undefined> {
    try {
      const response = await this.#request(clientStatePath, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return decodeClientState(record(await response.json()).state);
    } catch {}
    return undefined;
  }

  async load(): Promise<boolean> {
    const generation = ++this.#generation;
    this.#synced = false;
    clearTimeout(this.#timer);
    const saved = await this.#read();
    if (generation !== this.#generation || !saved) return false;
    if (!this.#dirty.has('automationFailedSeen')) this.#pendingSeen.clear();
    const next: ClientState = { ...defaultClientState, ...saved };
    for (const key of this.#dirty) Object.assign(next, { [key]: this.#values[key] });
    this.#values = next;
    this.#synced = true;
    for (const listener of this.#listeners) listener();
    if (this.#dirty.size) void this.flush();
    return true;
  }

  async reload(): Promise<boolean> {
    if (!this.#synced) return false;
    const generation = this.#generation;
    const saved = await this.#read();
    if (generation !== this.#generation || !this.#synced || !saved) return false;
    const merged: Record<string, string> = { ...saved.automationFailedSeen };
    for (const [id, runId] of this.#pendingSeen) merged[id] = runId;
    const nextSeen = Object.keys(merged).length ? merged : undefined;
    if (same(this.#values.automationFailedSeen, nextSeen)) return true;
    this.#values = { ...this.#values, automationFailedSeen: nextSeen };
    for (const listener of this.#listeners) listener();
    if (this.#pendingSeen.size) {
      this.#dirty.add('automationFailedSeen');
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => void this.flush(), saveDelayMs);
    }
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
    if (!this.#synced) throw new Error('未保存到主机：尚未读取到主机上的界面设置，改动只在此页面生效。');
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
    if (!this.#synced) throw new Error('保存失败：尚未读取到主机上的界面设置。');
    const generation = this.#generation;
    const sent = this.#writes.then(() => this.#patch(JSON.stringify(patch), false));
    this.#writes = sent.then(() => undefined);
    const status = await sent;
    if (status < 200 || status >= 300) throw new Error(status ? `保存失败：主机答复 HTTP ${status}，请重试。` : '保存失败：无法连接主机，请重试。');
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

  #trackSeen(
    previous: Readonly<Record<string, string>> | undefined,
    next: Readonly<Record<string, string>> | undefined,
  ) {
    const prev = previous ?? {};
    const cur = next ?? {};
    for (const [id, runId] of Object.entries(cur)) {
      if (prev[id] !== runId) this.#pendingSeen.set(id, runId);
    }
    for (const id of this.#pendingSeen.keys()) {
      if (!cur[id]) this.#pendingSeen.delete(id);
    }
  }

  #send(leaving: boolean): Promise<number | undefined> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#synced || !this.#dirty.size) return this.#writes.then(() => undefined);
    const keys = [...this.#dirty];
    const sentSeen = this.#dirty.has('automationFailedSeen') ? new Map(this.#pendingSeen) : undefined;
    this.#dirty.clear();
    const body = JSON.stringify(Object.fromEntries(keys.map(key => [key, this.#values[key] ?? null])));
    const send = async () => {
      const status = await this.#patch(body, leaving);
      if ((status >= 200 && status < 300) || status === 400 || status === 413) {
        if (sentSeen) {
          for (const [id, runId] of sentSeen) {
            if (this.#pendingSeen.get(id) === runId) this.#pendingSeen.delete(id);
          }
        }
      } else {
        for (const key of keys) this.#dirty.add(key);
      }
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
