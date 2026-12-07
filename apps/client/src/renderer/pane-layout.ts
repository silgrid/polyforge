import type { Session } from '../shared/contract.ts';

export const maxPanes = 4;
export const dividerSize = 10;
export const minPaneHeight = 230;

export type Axis = 'columns' | 'rows';
/**
 * A 网页 tab (端口, PORTS polyforge#308; desktop only): a dev server's page in an iframe of the host page through
 * /preview/<port><path> (WebTab.tsx). One per port; its id `web:<port>` never names a session (session ids are
 * [A-Za-z0-9_-]). `path` is the page's place under /preview/<port>, `title` its document's title or 「端口 <port>」.
 */
export type WebTab = { kind: 'web'; id: string; port: number; path: string; title: string };
/**
 * A page tab: 数据迁移 or 重建环境 of one workspace on this host (MigrationPanel.tsx, RebuildPanel.tsx), one per page and
 * workspace, so opening it again only brings it forward. It stays mounted behind other tabs: what it was choosing
 * survives a look at a session. Its id `<page>:<workspace path>` names no session either.
 */
export type PageKind = 'migration' | 'rebuild';
export type PageTab = { kind: 'page'; page: PageKind; id: string; workspace: string; title: string };
export type Tab = Session | WebTab | PageTab;
export const isWebTab = (tab: Tab | undefined): tab is WebTab => (tab as WebTab | undefined)?.kind === 'web';
export const isPageTab = (tab: Tab | undefined): tab is PageTab => (tab as PageTab | undefined)?.kind === 'page';
export const isSessionTab = (tab: Tab | undefined): tab is Session => Boolean(tab) && !isWebTab(tab) && !isPageTab(tab);
export const pageLabels: Record<PageKind, string> = { migration: '数据迁移', rebuild: '重建环境' };
export const pageTabId = (page: PageKind, workspace: string) => `${page}:${workspace}`;
const validWorkspace = (path: string) => path.startsWith('/') && path.length <= 4_096 && !/[\0\n\r]/.test(path);
const lastSegment = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
/** `name`: the workspace's name as the sidebar shows it; until it is known, the last part of its path. */
export function pageTab(page: PageKind, workspace: string, name = lastSegment(workspace)): PageTab {
  return { kind: 'page', page, id: pageTabId(page, workspace), workspace, title: `${pageLabels[page]} · ${name}` };
}
export const webTabId = (port: number) => `web:${port}`;
const maxWebPath = 2_048;
const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65_535;
/**
 * A path under /preview/<port> as a URL keeps it: from its slash, no whitespace, not another host's `//`, and already in
 * its resolved form, so no `..` (`%2e%2e` included) leaves the port for another one or the host's API (previewTarget
 * resolves a typed or linked one first).
 */
export function validWebPath(port: number, path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.length > maxWebPath || /\s/.test(path)) return false;
  const url = URL.parse(`/preview/${port}${path}`, 'http://host');
  return !!url && `${url.pathname}${url.search}${url.hash}` === `/preview/${port}${path}` && !/%(?:2f|5c)/i.test(url.pathname);
}
export function webTab(port: number, path = '/', title = `端口 ${port}`): WebTab {
  return { kind: 'web', id: webTabId(port), port, path: validWebPath(port, path) ? path : '/', title };
}
export type Pane = { kind: 'pane'; id: number; tabs: Tab[]; active?: string };
export type Split = { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: PaneNode; second: PaneNode };
export type PaneNode = Pane | Split;
export type PaneLayout = { tree: PaneNode; selected: number; nextId: number; reveal: number };
export type PaneAction =
  | { type: 'reset' }
  | { type: 'restore'; layout: PaneLayout }
  | { type: 'select'; pane: number }
  /** `after`: a new tab goes right after that tab of the same pane (else last). */
  | { type: 'open'; row: Tab; pane?: number; fallbackToSelected?: boolean; after?: string }
  /** The page tabs take their workspaces' names (the sidebar's), by workspace path. */
  | { type: 'page-names'; names: Map<string, string> }
  /**
   * A 网页 tab's page moved (its path) or named itself (its title, kept when absent); the tab stays where it is. A path
   * the page did not report itself (a reply's link to an open port) moves the page there (WebTab.tsx).
   */
  | { type: 'web-page'; id: string; path: string; title?: string }
  /** Puts `row` in the place of the tab `id` and makes it active; without that tab it opens `row` in `pane`. */
  | { type: 'replace'; id: string; row: Session; pane: number }
  | { type: 'close-tab'; pane: number; id: string }
  | { type: 'split'; pane: number; axis: Axis }
  | { type: 'merge'; pane: number }
  | { type: 'resize'; split: number; ratio: number }
  | { type: 'refresh'; rows: Map<string, Session> };

const emptyPane = (id: number): Pane => ({ kind: 'pane', id, tabs: [] });
export const initialPaneLayout: PaneLayout = { tree: emptyPane(0), selected: 0, nextId: 1, reveal: 0 };

export function listPanes(node: PaneNode): Pane[] {
  return node.kind === 'pane' ? [node] : [...listPanes(node.first), ...listPanes(node.second)];
}

function updateNode(node: PaneNode, id: number, update: (node: PaneNode) => PaneNode): PaneNode {
  if (node.id === id) return update(node);
  if (node.kind === 'pane') return node;
  const first = updateNode(node.first, id, update);
  const second = updateNode(node.second, id, update);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function trackCount(node: PaneNode, axis: Axis): number {
  if (node.kind === 'pane' || node.axis !== axis) return 1;
  return trackCount(node.first, axis) + trackCount(node.second, axis);
}

function balance(node: PaneNode, axis: Axis): PaneNode {
  if (node.kind === 'pane' || node.axis !== axis) return node;
  const first = balance(node.first, axis);
  const second = balance(node.second, axis);
  return { ...node, first, second, even: true, ratio: 100 * trackCount(first, axis) / trackCount(node, axis) };
}

function splitGroup(node: PaneNode, pane: number, axis: Axis): PaneNode | undefined {
  if (node.kind === 'pane') return node.id === pane ? node : undefined;
  const child = listPanes(node.first).some(item => item.id === pane) ? node.first : node.second;
  const group = splitGroup(child, pane, axis);
  return group === child && node.axis === axis ? node : group;
}

function dropPane(node: PaneNode, id: number): PaneNode | undefined {
  if (node.kind === 'pane') return node.id === id ? undefined : node;
  const first = dropPane(node.first, id);
  const second = dropPane(node.second, id);
  if (!first || !second) return first ?? second;
  if (first === node.first && second === node.second) return node;
  const ratio = node.even ? 100 * trackCount(first, node.axis) / (trackCount(first, node.axis) + trackCount(second, node.axis)) : node.ratio;
  return { ...node, first, second, ratio };
}

function refreshTabs(node: PaneNode, rows: Map<string, Session>): PaneNode {
  if (node.kind === 'split') return { ...node, first: refreshTabs(node.first, rows), second: refreshTabs(node.second, rows) };
  return { ...node, tabs: node.tabs.map(row => isSessionTab(row) ? rows.get(row.id) ?? row : row) };
}

function namePages(node: PaneNode, names: Map<string, string>): PaneNode {
  if (node.kind === 'split') {
    const first = namePages(node.first, names);
    const second = namePages(node.second, names);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  let changed = false;
  const tabs = node.tabs.map(row => {
    const name = isPageTab(row) ? names.get(row.workspace) : undefined;
    if (!isPageTab(row) || name === undefined) return row;
    const named = pageTab(row.page, row.workspace, name);
    if (named.title === row.title) return row;
    changed = true;
    return named;
  });
  return changed ? { ...node, tabs } : node;
}

function updateWebTab(node: PaneNode, id: string, path: string, title: string | undefined): PaneNode {
  if (node.kind === 'split') {
    const first = updateWebTab(node.first, id, path, title);
    const second = updateWebTab(node.second, id, path, title);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  }
  const index = node.tabs.findIndex(row => row.id === id);
  const tab = node.tabs[index];
  if (!isWebTab(tab) || (tab.path === path && (title ?? tab.title) === tab.title) || !validWebPath(tab.port, path)) return node;
  return { ...node, tabs: node.tabs.with(index, { ...tab, path, title: title ?? tab.title }) };
}

export function reducePanes(layout: PaneLayout, action: PaneAction): PaneLayout {
  const { tree, selected, nextId, reveal } = layout;
  if (action.type === 'reset') return initialPaneLayout;
  if (action.type === 'restore') return { ...action.layout, reveal: reveal + 1 };
  if (action.type === 'refresh') return { ...layout, tree: refreshTabs(tree, action.rows) };
  if (action.type === 'page-names') {
    const named = namePages(tree, action.names);
    return named === tree ? layout : { ...layout, tree: named };
  }
  if (action.type === 'web-page') {
    const updated = updateWebTab(tree, action.id, action.path, action.title);
    return updated === tree ? layout : { ...layout, tree: updated };
  }
  if (action.type === 'replace') {
    const owner = listPanes(tree).find(item => item.tabs.some(row => row.id === action.id));
    if (!owner) return reducePanes(layout, { type: 'open', row: action.row, pane: action.pane, fallbackToSelected: true });
    const tabs = owner.tabs.map(row => row.id === action.id ? action.row : row);
    const updated = updateNode(tree, owner.id, () => ({ ...owner, tabs, active: action.row.id }));
    return { ...layout, tree: updated, selected: owner.id, reveal: reveal + 1 };
  }
  if (action.type === 'resize') {
    const ratio = Math.max(20, Math.min(80, Math.round(action.ratio)));
    const resized = updateNode(tree, action.split, node => node.kind === 'split' && node.ratio !== ratio
      ? { ...node, ratio, even: false } : node);
    return resized === tree ? layout : { ...layout, tree: resized };
  }

  const panes = listPanes(tree);
  const pane = panes.find(item => item.id === (action.pane ?? selected)) ??
    (action.type === 'open' && action.fallbackToSelected ? panes.find(item => item.id === selected) : undefined);
  if (!pane) return layout;
  switch (action.type) {
    case 'select': return selected === pane.id ? layout : { ...layout, selected: pane.id };
    case 'open': {
      // A tab belongs to one pane for its entire lifetime, including when it is in the background.
      const existing = panes.find(item => item.tabs.some(row => row.id === action.row.id));
      const owner = existing ?? pane;
      const after = action.after === undefined ? -1 : owner.tabs.findIndex(row => row.id === action.after);
      const tabs = existing ? owner.tabs : after < 0 ? [...owner.tabs, action.row] : owner.tabs.toSpliced(after + 1, 0, action.row);
      const updated = updateNode(tree, owner.id, () => ({ ...owner, tabs, active: action.row.id }));
      return { ...layout, tree: updated, selected: owner.id, reveal: reveal + 1 };
    }
    case 'close-tab': {
      const index = pane.tabs.findIndex(row => row.id === action.id);
      if (index < 0) return layout;
      const active = pane.active === action.id ? (pane.tabs[index + 1] ?? pane.tabs[index - 1])?.id : pane.active;
      const tabs = pane.tabs.filter(row => row.id !== action.id);
      return { ...layout, selected: pane.id, tree: updateNode(tree, pane.id, () => ({ ...pane, tabs, active })) };
    }
    case 'split': {
      if (panes.length >= maxPanes) return layout;
      const added = emptyPane(nextId);
      const updated = updateNode(tree, pane.id, () => ({ kind: 'split', id: nextId + 1, axis: action.axis,
        ratio: 50, even: true, first: pane, second: added }));
      const group = splitGroup(updated, added.id, action.axis);
      return { ...layout, selected: added.id, nextId: nextId + 2, reveal: reveal + 1,
        tree: group ? updateNode(updated, group.id, node => balance(node, action.axis)) : updated };
    }
    case 'merge': {
      const index = panes.indexOf(pane);
      if (index === 0) return layout;
      const neighbor = panes[index + 1] ?? panes[index - 1];
      const merged = updateNode(tree, neighbor.id, () => ({ ...neighbor, tabs: [...neighbor.tabs, ...pane.tabs], active: neighbor.active ?? pane.active }));
      return { ...layout, selected: neighbor.id, reveal: reveal + 1, tree: dropPane(merged, pane.id) ?? tree };
    }
  }
}

type Rect = { left: number; top: number; width: number; height: number };
type Placement = { node: Pane; rect: Rect } | { node: Split; rect: Rect; length: number; origin: number };

export function minSize(node: PaneNode, axis: Axis, paneWidth: number): number {
  if (node.kind === 'pane') return axis === 'columns' ? paneWidth : minPaneHeight;
  const first = minSize(node.first, axis, paneWidth);
  const second = minSize(node.second, axis, paneWidth);
  return axis === node.axis ? first + dividerSize + second : Math.max(first, second);
}

export function placePanes(tree: PaneNode, width: number, height: number, paneWidth: number): Placement[] {
  const items: Placement[] = [];
  function place(node: PaneNode, rect: Rect) {
    if (node.kind === 'pane') {
      items.push({ node, rect });
      return;
    }
    const [position, size] = node.axis === 'columns' ? ['left', 'width'] as const : ['top', 'height'] as const;
    const length = rect[size];
    const available = length - dividerSize;
    // With equal tracks, include the dividers already nested inside each branch.
    const requested = node.even ? (length + dividerSize) * node.ratio / 100 - dividerSize : available * node.ratio / 100;
    const first = Math.max(minSize(node.first, node.axis, paneWidth), Math.min(requested, available - minSize(node.second, node.axis, paneWidth)));
    place(node.first, { ...rect, [size]: first });
    items.push({ node, rect: { ...rect, [position]: rect[position] + first, [size]: dividerSize }, length: available, origin: rect[position] });
    place(node.second, { ...rect, [position]: rect[position] + first + dividerSize, [size]: available - first });
  }
  place(tree, { left: 0, top: 0, width, height });
  return items;
}

// A saved layout keeps session ids, each 网页 tab as `web:<port><path>` and each page tab as its id (an older page finds no
// session by those and skips them); restoring maps the ids back to the current session list.
export type SavedPaneNode =
  | { kind: 'pane'; id: number; tabs: string[]; active?: string }
  | { kind: 'split'; id: number; axis: Axis; ratio: number; even: boolean; first: SavedPaneNode; second: SavedPaneNode };
export type SavedPaneLayout = { tree: SavedPaneNode; selected: number; nextId: number };

function saveNode(node: PaneNode): SavedPaneNode {
  if (node.kind === 'pane') return { kind: 'pane', id: node.id, tabs: node.tabs.map(row => isWebTab(row) ? `${row.id}${row.path}` : row.id),
    ...(node.active ? { active: node.active } : {}) };
  return { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first: saveNode(node.first), second: saveNode(node.second) };
}

export function savePaneLayout({ tree, selected, nextId }: PaneLayout): SavedPaneLayout {
  return { tree: saveNode(tree), selected, nextId };
}

const validId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Rebuilds a stored layout. Sessions that no longer exist are skipped; malformed input yields undefined. */
export function restorePaneLayout(saved: unknown, rows: Map<string, Session>): PaneLayout | undefined {
  if (!saved || typeof saved !== 'object') return undefined;
  const { tree, selected, nextId } = saved as Record<string, unknown>;
  const ids = new Set<number>();
  const placed = new Set<string>();
  let panes = 0;
  function restore(value: unknown, depth: number): PaneNode | undefined {
    if (!value || typeof value !== 'object' || depth > maxPanes) return undefined;
    const node = value as Record<string, unknown>;
    if (!validId(node.id) || ids.has(node.id)) return undefined;
    ids.add(node.id);
    if (node.kind === 'pane') {
      if (++panes > maxPanes || !Array.isArray(node.tabs)) return undefined;
      const tabs: Tab[] = [];
      for (const id of node.tabs) {
        const saved = typeof id === 'string' ? /^web:([1-9][0-9]{0,4})(\/.*)$/s.exec(id) : null;
        const web = saved && validPort(Number(saved[1])) && validWebPath(Number(saved[1]), saved[2]) ? webTab(Number(saved[1]), saved[2]) : undefined;
        const page = typeof id === 'string' ? /^(migration|rebuild):(\/.*)$/s.exec(id) : null;
        const opened = web ?? (page && validWorkspace(page[2]) ? pageTab(page[1] as PageKind, page[2]) : undefined);
        const row = opened ? (placed.has(opened.id) ? undefined : opened)
          : typeof id === 'string' && !saved && !page && !placed.has(id) ? rows.get(id) : undefined;
        if (!row) continue;
        placed.add(row.id);
        tabs.push(row);
      }
      const active = tabs.find(row => row.id === node.active)?.id ?? tabs[0]?.id;
      return { kind: 'pane', id: node.id, tabs, ...(active ? { active } : {}) };
    }
    if (node.kind !== 'split' || (node.axis !== 'columns' && node.axis !== 'rows') || typeof node.even !== 'boolean' ||
        typeof node.ratio !== 'number' || !(node.ratio >= 20 && node.ratio <= 80)) return undefined;
    const first = restore(node.first, depth + 1);
    const second = first && restore(node.second, depth + 1);
    return second && { kind: 'split', id: node.id, axis: node.axis, ratio: node.ratio, even: node.even, first, second };
  }
  const root = restore(tree, 0);
  if (!root) return undefined;
  const all = listPanes(root);
  return { tree: root, selected: all.find(pane => pane.id === selected)?.id ?? all[0].id,
    nextId: Math.max(validId(nextId) ? nextId : 0, Math.max(...ids) + 1), reveal: 0 };
}
