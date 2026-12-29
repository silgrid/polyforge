import type { Session, Workspace } from '@polyforge/contract';

const fence = /^\s*(`{3,}|~{3,}).*$/gm;
const image = /!\[([^\]]*)\]\([^)]*\)/g;
const link = /\[([^\]]+)\]\([^)]*\)/g;
const url = /\bhttps?:\/\/([^/\s)]+)[^\s)]*/g;
const path = /(?<![\w.:/-])(?:(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)+|[\w.@+-]+\/[\w.@+-]+\/(?:[\w.@+-]+\/)*)([\w.@+-]+)\/?(?![\w/])/g;
const linePrefix = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm;
const emphasis = /(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1|(?<![\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])|(?<![\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g;
const sentence = /^.*?(?:[。！？；]|[.!?](?=\s|$))/u;

export function readableTitle(text: string): string {
  const plain = text.replace(fence, '').replace(image, '$1').replace(link, '$1').replace(url, '$1').replace(linePrefix, '')
    .replace(emphasis, (_, _mark, strong, star, under) => strong ?? star ?? under).replace(/`+/g, '').replace(path, '$1');
  const line = plain.split('\n').map(item => item.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  const first = sentence.exec(line)?.[0].trim();
  return (first && Array.from(first).length >= 4 ? first : line) || text.trim();
}

export function pickerRows(rows: Session[], term: string, describe: (row: Session) => string) {
  const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: Session) => {
    const text = `${row.title} ${readableTitle(row.title)} ${describe(row)} ${row.cwd}`.toLowerCase();
    return words.every(word => text.includes(word));
  };
  const latest = (row: Session) => row.lastMessageAt ?? Number.MAX_SAFE_INTEGER;
  const sorted = rows.filter(matches).sort((a, b) => latest(b) - latest(a));
  return { live: sorted.filter(row => !row.deletedWorkspace), deleted: sorted.filter(row => row.deletedWorkspace) };
}

export type PickerPlace = { key: string; name: string; note: string };
export function pickerGroups(rows: Session[], place: (row: Session) => PickerPlace) {
  return [...Map.groupBy(rows, row => place(row).key)].map(([key, rows]) => ({ key, name: place(rows[0]!).name, rows }))
    .sort((a, b) => Number(!a.key) - Number(!b.key));
}

export const projectWorkspaces = (workspaces: readonly Workspace[], { profile, project }: { profile: string; project: string }) =>
  workspaces.filter(row => !row.disabled && row.bindings.some(binding => binding.profile === profile && binding.projects.includes(project)));

export function draftWith(draft: string, text: string): string {
  if (draft.trimEnd().endsWith(text.trimEnd())) return draft;
  return draft + (!draft || draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n') + text;
}
