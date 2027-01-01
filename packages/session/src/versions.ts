import { diff, isDeepStrictEqual } from 'node:util';
import type { AgentTextChange, DraftSave, ShareMark, Versions as VersionReply } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';

type Saved<Text> = Text & { at: string; shared?: ShareMark[] };
/** `using`: a version; none is the official text. `seen`: the official text its user last knew, there until the update is answered. */
export type Versions<Text> = { using?: string; versions?: Saved<Text>[]; official?: Saved<Text>; seen?: Text };

type TextParts<Text> = {
  pick: (text: Text) => Text;
  changes: (before: Text, after: Text) => AgentTextChange[];
};

function minuteOf(date = new Date()): string {
  return date.toLocaleString('sv-SE').slice(0, 'YYYY-MM-DD HH:MM'.length);
}

export function createVersions<Text extends object>({ pick, changes }: TextParts<Text>) {
  const sameText = (one: Text, other: Text) => isDeepStrictEqual(pick(one), pick(other));

  function savedAs(text: Text, at?: Date): Saved<Text> {
    return { at: minuteOf(at), ...pick(text) };
  }

  function namesOf(versions: readonly { at: string }[]): string[] {
    const counts = new Map<string, number>();
    return versions.map(({ at }) => {
      const day = at.slice(0, 'YYYY-MM-DD'.length).replaceAll('-', '');
      const count = (counts.get(day) ?? 0) + 1;
      counts.set(day, count);
      return `${day}.${count}`;
    });
  }

  function nextVersion({ versions = [] }: Versions<Text>): string {
    return namesOf([...versions, { at: minuteOf() }]).at(-1)!;
  }

  function savedAt({ versions = [] }: Versions<Text>, version: unknown): number {
    return namesOf(versions).findIndex(name => name === version);
  }

  const isShared = (kept: Versions<Text>, version: string | undefined) =>
    Boolean(version && kept.versions?.[savedAt(kept, version)]?.shared?.length);

  type Began = (Text & { version?: string }) | undefined;

  function overwriteTarget(kept: Versions<Text>, began: Began, present: Text): string | undefined {
    if (!kept.using || !began || kept.using !== began.version || !sameText(began, present)) return undefined;
    if (isShared(kept, kept.using)) return undefined;
    return kept.using;
  }

  function requireOverwrite(kept: Versions<Text>, began: Began, present: Text | undefined): void {
    if (!present) throw failure(409, '新建的还没有版本，不能覆盖。');
    if (overwriteTarget(kept, began, present)) return;
    if (!kept.using) throw failure(409, '现在用的是官方版本，不能覆盖。');
    if (isShared(kept, kept.using)) throw failure(409, '公开过的版本不能覆盖，请保存为新版本。');
    throw failure(409, '开始编辑以后，在用的内容换过了，不能覆盖。');
  }

  function saveChoice(kept: Versions<Text>, began: Began, present: Text): DraftSave {
    const overwrite = overwriteTarget(kept, began, present);
    return { next: nextVersion(kept), ...(overwrite && { overwrite }) };
  }

  function addVersion<K extends Versions<Text>>(kept: K, text: Text): K {
    const versions = [...kept.versions ?? [], savedAs(text)];
    return { ...kept, versions, using: namesOf(versions).at(-1) };
  }

  function replaceVersion<K extends Versions<Text>>(kept: K, text: Text): K {
    const versions = [...kept.versions ?? []];
    const at = savedAt(kept, kept.using);
    versions[at] = { at: versions[at]!.at, ...pick(text) };
    return { ...kept, versions };
  }

  function markShared<K extends Versions<Text>>(kept: K, version: unknown, mark: ShareMark): K {
    const versions = [...kept.versions ?? []];
    const at = savedAt(kept, version);
    if (at < 0) throw failure(404, '没有这个版本。');
    const saved = versions[at]!;
    const existing = saved.shared ?? [];
    const duplicate = existing.some(item => item.hub === mark.hub && item.hash === mark.hash);
    if (duplicate) return kept;
    versions[at] = { ...saved, shared: [...existing, { hub: mark.hub, hash: mark.hash }] };
    return { ...kept, versions };
  }

  function sharedMarks({ versions = [] }: Versions<Text>): ShareMark[] {
    return versions.flatMap(saved => saved.shared ?? []);
  }

  function versionText(kept: Versions<Text>, version: unknown): Text {
    const found = kept.versions?.[savedAt(kept, version)];
    if (!found) throw failure(404, '没有这个版本。');
    return pick(found);
  }

  /** A host that knows no versions may have saved an agent of one's own: delete with the first release after v0.3. */
  function withPresent(kept: Versions<Text>, present: Text): Versions<Text> {
    const known = kept.using !== undefined && sameText(versionText(kept, kept.using), present);
    return known ? kept : addVersion(kept, present);
  }

  function withOfficial(kept: Versions<Text>, official: Text): Versions<Text> {
    if (kept.official && sameText(kept.official, official)) return kept;
    const { seen, ...rest } = kept;
    const known = seen ?? kept.official;
    const news = kept.using !== undefined && known !== undefined && !sameText(known, official);
    return { ...rest, official: savedAs(official), ...(news && { seen: pick(known) }) };
  }

  function versionsReply({ versions = [], official, seen }: Versions<Text>, present: Text): VersionReply<Text> {
    const names = namesOf(versions);
    return {
      versions: versions.map((saved, index) => {
        const text = pick(saved);
        const compared = official ? changes(pick(official), text) : changes(text, pick(present));
        return {
          version: names[index]!,
          at: saved.at,
          text,
          changes: compared,
          ...(saved.shared?.length && { shared: saved.shared }),
        };
      }),
      ...(official && { official: { at: official.at, text: pick(official) } }),
      ...(official && seen && { news: changes(pick(seen), pick(official)) }),
    };
  }

  return {
    sameText, savedAs, namesOf, requireOverwrite, saveChoice, addVersion, replaceVersion, markShared, sharedMarks,
    versionText, withPresent, withOfficial, versionsReply,
  };
}

export function checkedText(field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 20_000) throw failure(400, `${field}须有 1 到 20000 个字。`);
  return value;
}

const unnumbered = (line: string) => line.replace(/^(\s*)\d+\. /, '$1#. ');
const linesOf = (text: string | undefined) => text ? text.split('\n') : [];

export function linesBetween(before: string | undefined, after: string | undefined): AgentTextChange['lines'] {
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
