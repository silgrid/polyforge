import { diff, isDeepStrictEqual } from 'node:util';
import type { AgentText, AgentTextChange, AgentVersions } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';

type SavedText = AgentText & { at: string };
/** `using`: a version; none is the official text. `seen`: the official text its user last knew, there until the update is answered. */
export type Versions = { using?: string; versions?: SavedText[]; official?: SavedText; seen?: AgentText };

export function textOf({ note, prompt, opening, openings }: AgentText): AgentText {
  return { note, prompt, ...(opening && { opening }), ...(openings && { openings }) };
}

export const sameText = (one: AgentText, other: AgentText) => isDeepStrictEqual(textOf(one), textOf(other));

function savedNow(text: AgentText): SavedText {
  const at = new Date().toLocaleString('sv-SE').slice(0, 'YYYY-MM-DD HH:MM'.length);
  return { at, ...textOf(text) };
}

function namesOf(versions: SavedText[]): string[] {
  const counts = new Map<string, number>();
  return versions.map(({ at }) => {
    const day = at.slice(0, 'YYYY-MM-DD'.length).replaceAll('-', '');
    const count = (counts.get(day) ?? 0) + 1;
    counts.set(day, count);
    return `${day}.${count}`;
  });
}

export function addVersion(kept: Versions, text: AgentText): Versions {
  const versions = [...kept.versions ?? [], savedNow(text)];
  return { ...kept, versions, using: namesOf(versions).at(-1) };
}

export function versionText({ versions = [] }: Versions, version: unknown): AgentText {
  const found = versions[namesOf(versions).findIndex(name => name === version)];
  if (!found) throw failure(404, '没有这个版本。');
  return textOf(found);
}

/** A host that knows no versions may have saved an agent of one's own: delete with the first release after v0.3. */
export function withPresent(kept: Versions, present: AgentText): Versions {
  const known = kept.using !== undefined && sameText(versionText(kept, kept.using), present);
  return known ? kept : addVersion(kept, present);
}

export function withOfficial(kept: Versions, official: AgentText): Versions {
  if (kept.official && sameText(kept.official, official)) return kept;
  const { seen, ...rest } = kept;
  const known = seen ?? kept.official;
  const news = kept.using !== undefined && known !== undefined && !sameText(known, official);
  return { ...rest, official: savedNow(official), ...(news && { seen: textOf(known) }) };
}

/** An item put into a numbered list changes the numbers after it: those lines count as the same. */
const unnumbered = (line: string) => line.replace(/^(\s*)\d+\. /, '$1#. ');
const linesOf = (text: string | undefined) => text ? text.split('\n') : [];

function linesBetween(before: string | undefined, after: string | undefined): AgentTextChange['lines'] {
  const old = linesOf(before);
  const next = linesOf(after);
  let from = 0;
  let to = 0;
  return diff(old.map(unnumbered), next.map(unnumbered)).map(([side]) => {
    if (side === 1) return { change: 'remove', text: old[from++]! };
    if (side === -1) return { change: 'add', text: next[to++]! };
    from++;
    return { text: next[to++]! };
  });
}

function changesBetween(before: AgentText, after: AgentText): AgentTextChange[] {
  const old: Record<string, string | undefined> = { ...before.openings, ...before, openings: undefined };
  const next: Record<string, string | undefined> = { ...after.openings, ...after, openings: undefined };
  const projects = Object.keys({ ...before.openings, ...after.openings });
  return ['note', 'opening', ...projects, 'prompt']
    .filter(part => (old[part] ?? '') !== (next[part] ?? ''))
    .map(part => ({ part, lines: linesBetween(old[part], next[part]) }));
}

export function versionsReply({ versions = [], official, seen }: Versions, present: AgentText): AgentVersions {
  const names = namesOf(versions);
  return {
    versions: versions.map((saved, index) => {
      const text = textOf(saved);
      const changes = official ? changesBetween(official, text) : changesBetween(text, present);
      return { version: names[index]!, at: saved.at, text, changes };
    }),
    ...(official && { official: { at: official.at, text: textOf(official) } }),
    ...(official && seen && { news: changesBetween(seen, official) }),
  };
}
