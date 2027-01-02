import { hasNews, onlineMark } from '@polyforge/contract';
import type { LaneEntry, LibraryEditingState, ShareKind, ShareMark, ShareOrigin, ShareRow } from '@polyforge/contract';

export type LibrarySource = {
  builtin?: boolean;
  customized?: boolean;
  origin?: ShareOrigin;
};

export type LibraryTagTone = 'blue' | 'green' | 'amber' | 'red';

export type LibraryTag = {
  label: string;
  tone?: LibraryTagTone;
};

export type LibraryGroupKind = 'installed' | 'custom';

export type LibraryGroup<T> = {
  kind: LibraryGroupKind;
  label: string;
  rows: T[];
};

export const libraryGroupLabels: Record<LibraryGroupKind, string> = {
  installed: '已安装',
  custom: '自定义',
};

export const isCustom = (item: LibrarySource): boolean => !item.builtin && !item.customized && !item.origin;

export function agentTypeRank(agent: { onDuty?: boolean; callable?: boolean }, hasTimers = false): number {
  if (agent.onDuty) return 0;
  if (hasTimers) return 1;
  if (agent.callable) return 2;
  return 3;
}

export function skillTypeRank(skill: { fixed?: string }): number {
  return skill.fixed ? 1 : 0;
}

export type LibraryGroupOptions<T> = {
  name: (item: T) => string;
  builtin: (item: T) => boolean;
  origin?: (item: T) => ShareOrigin | undefined;
  author?: (origin: ShareOrigin) => string;
  typeRank?: (item: T) => number;
};

type IndexedItem<T> = {
  item: T;
  index: number;
  builtin: boolean;
  author: string;
  typeRank: number;
  name: string;
};

function compareInstalled<T>(a: IndexedItem<T>, b: IndexedItem<T>): number {
  if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
  if (!a.builtin) {
    const byAuthor = a.author.localeCompare(b.author, 'zh-CN');
    if (byAuthor !== 0) return byAuthor;
  }
  const byType = a.typeRank - b.typeRank;
  if (byType !== 0) return byType;
  return a.builtin ? a.index - b.index : a.name.localeCompare(b.name, 'zh-CN');
}

function compareCustom<T>(a: IndexedItem<T>, b: IndexedItem<T>): number {
  const byType = a.typeRank - b.typeRank;
  if (byType !== 0) return byType;
  return a.name.localeCompare(b.name, 'zh-CN');
}

export function partitionLibrary<T>(items: readonly T[], options: LibraryGroupOptions<T>): { installed: T[]; custom: T[] } {
  const installed: IndexedItem<T>[] = [];
  const custom: IndexedItem<T>[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const builtin = options.builtin(item);
    const origin = options.origin?.(item);
    const author = !builtin && origin ? (options.author ? options.author(origin) : origin.by) : '';
    const entry: IndexedItem<T> = {
      item,
      index,
      builtin,
      author,
      typeRank: options.typeRank ? options.typeRank(item) : 0,
      name: options.name(item),
    };
    if (builtin || origin) installed.push(entry);
    else custom.push(entry);
  }
  installed.sort(compareInstalled);
  custom.sort(compareCustom);
  return {
    installed: installed.map(entry => entry.item),
    custom: custom.map(entry => entry.item),
  };
}

export function libraryGroups<T>(items: readonly T[], options: LibraryGroupOptions<T>): LibraryGroup<T>[] {
  const { installed, custom } = partitionLibrary(items, options);
  const groups: LibraryGroup<T>[] = [
    { kind: 'installed', label: libraryGroupLabels.installed, rows: installed },
    { kind: 'custom', label: libraryGroupLabels.custom, rows: custom },
  ];
  return groups.filter(group => group.rows.length > 0);
}

export type LibraryTagsOptions = {
  builtin?: boolean;
  origin?: ShareOrigin;
  author?: string;
  readOnly?: boolean;
  modified?: boolean;
  officialNews?: boolean;
  shareKind?: ShareKind;
  shareId?: string;
  shared?: readonly ShareMark[];
  published?: boolean;
  shareRows?: readonly ShareRow[];
  typeTags?: readonly LibraryTag[];
  statusTags?: readonly LibraryTag[];
};

export function libraryTags(options: LibraryTagsOptions): LibraryTag[] {
  const tags: LibraryTag[] = [];
  if (options.builtin) {
    tags.push({ label: '内置' });
  } else if (options.origin) {
    tags.push({ label: `AIHub · ${options.author || options.origin.by}` });
  }
  if (options.readOnly) {
    tags.push({ label: '只读' });
  }
  if (options.typeTags) {
    tags.push(...options.typeTags);
  }
  if (options.modified) {
    tags.push({ label: '已修改' });
  }
  const shareNews = options.shareKind && options.shareRows
    ? Boolean(hasNews(options.shareKind, options.origin, options.shareRows, options.shared))
    : false;
  if (options.officialNews || shareNews) {
    tags.push({ label: '有更新', tone: 'blue' });
  }
  const published = options.published ?? (
    options.shareKind && options.shareId && options.shareRows
      ? onlineMark(options.shareKind, options.shared, options.shareId, options.shareRows).length > 0
      : false
  );
  if (published) {
    tags.push({ label: '已公开', tone: 'green' });
  }
  if (options.statusTags) {
    tags.push(...options.statusTags);
  }
  return tags;
}

export function pickLibraryItem<T>(options: {
  selected?: string;
  keyOf: (item: T) => string;
  all: readonly T[];
  visible: readonly T[];
  installed: readonly T[];
}): T | undefined {
  const { selected, keyOf, all, visible, installed } = options;
  const chosen = selected !== undefined ? all.find(item => keyOf(item) === selected) : undefined;
  return chosen ?? visible[0] ?? installed[0] ?? all[0];
}

export function savedEditingStates<T extends { id: string; editing?: LibraryEditingState }>(
  drafts: readonly T[],
  unsaved: readonly { id: string }[],
): ReadonlyMap<string, LibraryEditingState> {
  const unsavedIds = new Set(unsaved.map(row => row.id));
  return new Map(
    drafts
      .filter((item): item is T & { editing: LibraryEditingState } => Boolean(item.editing) && !unsavedIds.has(item.id))
      .map(item => [item.id, item.editing]),
  );
}

export const isInstalledVersion = (origin: ShareOrigin | undefined, label: string | undefined): boolean =>
  Boolean(origin && label === `AIHub ${origin.version}`);

export const isLaneBuiltin = (entry: Pick<LaneEntry, 'builtin' | 'customized'>): boolean =>
  entry.builtin === true || entry.customized === true;

export const isLaneModified = (
  entry: Pick<LaneEntry, 'customized' | 'origin' | 'versionLabel' | 'pending'>,
): boolean => !entry.pending && Boolean(
  entry.customized || (entry.origin && entry.versionLabel && !isInstalledVersion(entry.origin, entry.versionLabel)),
);

export function formatLibraryOption(name: string, tags: readonly LibraryTag[]): string {
  return tags.length > 0 ? `${name} · ${tags.map(tag => tag.label).join(' · ')}` : name;
}

export function laneLocalTags(
  entry: Pick<LaneEntry, 'builtin' | 'customized' | 'origin' | 'versionLabel' | 'news' | 'pending'>,
): LibraryTag[] {
  return libraryTags({
    builtin: isLaneBuiltin(entry),
    origin: entry.origin,
    modified: isLaneModified(entry),
    officialNews: Boolean(entry.news),
  });
}

export function laneOptionLabel(
  entry: Pick<LaneEntry, 'name' | 'builtin' | 'customized' | 'origin' | 'versionLabel' | 'news' | 'pending'>,
): string {
  return formatLibraryOption(entry.name, laneLocalTags(entry));
}

export function laneLibraryGroups<T extends Pick<LaneEntry, 'name' | 'builtin' | 'customized' | 'origin'>>(
  entries: readonly T[],
): LibraryGroup<T>[] {
  return libraryGroups(entries, {
    name: entry => entry.name,
    builtin: isLaneBuiltin,
    origin: entry => entry.origin,
  });
}
