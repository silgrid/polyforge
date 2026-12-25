// 「在当前窗格打开会话」's rows (App.tsx): a readable title, a search and the order. The host names a session by its
// owner's name, else by its first message (up to 160 characters, Markdown and paths included), and sends one `name`
// for both, so the picker reads every title the same way; the row's tooltip keeps the full text.
import type { Session, Workspace } from '@polyforge/contract';

const fence = /^\s*(`{3,}|~{3,}).*$/gm;
const image = /!\[([^\]]*)\]\([^)]*\)/g;
const link = /\[([^\]]+)\]\([^)]*\)/g;
const url = /\bhttps?:\/\/([^/\s)]+)[^\s)]*/g;
// A path reads as its last part: /a/b/App.tsx → App.tsx, ./docs/x.md → x.md, a/b/c → c. Two bare parts (「A/B 测试」)
// stay, as an owner's name may have them.
const path = /(?<![\w.:/-])(?:(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)+|[\w.@+-]+\/[\w.@+-]+\/(?:[\w.@+-]+\/)*)([\w.@+-]+)\/?(?![\w/])/g;
const linePrefix = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm;
const emphasis = /(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1|(?<![\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])|(?<![\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g;
// The first sentence ends at 。！？； or at . ! ? before a space.
const sentence = /^.*?(?:[。！？；]|[.!?](?=\s|$))/u;

/** A title for one line or two: the first sentence of its first line, without Markdown, links and paths. */
export function readableTitle(text: string): string {
  const plain = text.replace(fence, '').replace(image, '$1').replace(link, '$1').replace(url, '$1').replace(linePrefix, '')
    .replace(emphasis, (_, _mark, strong, star, under) => strong ?? star ?? under).replace(/`+/g, '').replace(path, '$1');
  const line = plain.split('\n').map(item => item.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  const first = sentence.exec(line)?.[0].trim();
  // A sentence of a word or two (「好。」) says less than the line it opens.
  return (first && Array.from(first).length >= 4 ? first : line) || text.trim();
}

/** The picker's rows: matching `term`, the latest used first; a deleted workspace's history after the rest. */
export function pickerRows(rows: Session[], term: string, describe: (row: Session) => string) {
  const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: Session) => {
    const text = `${row.title} ${readableTitle(row.title)} ${describe(row)} ${row.cwd}`.toLowerCase();
    return words.every(word => text.includes(word));
  };
  // A session this page created and the host has not listed yet is the newest (App.tsx's sidebar order).
  const latest = (row: Session) => row.lastMessageAt ?? Number.MAX_SAFE_INTEGER;
  const sorted = rows.filter(matches).sort((a, b) => latest(b) - latest(a));
  return { live: sorted.filter(row => !row.deletedWorkspace), deleted: sorted.filter(row => row.deletedWorkspace) };
}

/** The workspaces of this host in use that map a project; a workspace of several projects counts for each. */
export const projectWorkspaces = (workspaces: readonly Workspace[], { profile, project }: { profile: string; project: string }) =>
  workspaces.filter(row => !row.disabled && row.bindings.some(binding => binding.profile === profile && binding.projects.includes(project)));

/** `text` after what a message box holds, a blank line between; a box that ends with it already stays as it is. */
export function draftWith(draft: string, text: string): string {
  if (draft.trimEnd().endsWith(text.trimEnd())) return draft;
  return draft + (!draft || draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n') + text;
}
