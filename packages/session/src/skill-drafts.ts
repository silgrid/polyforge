import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, SkillDraft } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { SKILL_DRAFT_RULES } from './adapters/session-rules.ts';
import { draftNamed, namesIn, textIn } from './draft-files.ts';
import { checkedText } from './versions.ts';

export const skillAuthoring: Agent = { id: 'skill-authoring', builtin: true, name: '编辑技能', note: '', prompt: SKILL_DRAFT_RULES, public: false };
export const skillDraftRoot = (state: string) => join(state, 'skill-drafts');
const files = { text: 'skill.md', base: 'base.json' };

type InUse = { text: string; version?: string };

export function createSkillDrafts(state: string) {
  const root = skillDraftRoot(state);
  const home = (id: string) => join(root, id);
  const ids = () => namesIn(root);
  const dir = (id: unknown) => home(draftNamed(id, ids()));
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);

  function baseOf(id: string): InUse | undefined {
    try { return JSON.parse(textIn(join(home(id), files.base)) ?? '') as InUse; }
    catch { return undefined; }
  }

  function read(id: string, inUse: InUse): SkillDraft {
    const text = textIn(join(home(id), files.text)) ?? '';
    const base = baseOf(id);
    if (text === inUse.text || text === base?.text) return { id, text, untouched: true };
    const began = base?.version === inUse.version && base?.text === inUse.text;
    return { id, text, ...(!began && { moved: true }) };
  }

  function open(id: string, inUse: InUse): void {
    if (ids().includes(id) && !read(id, inUse).untouched) return;
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.text, inUse.text);
    put(id, files.base, `${JSON.stringify(inUse, null, 2)}\n`);
  }

  function write(id: string, text: unknown): void {
    dir(id);
    put(id, files.text, checkedText('正文', text));
  }

  function changedText(id: string, inUse: InUse, anyway: unknown): string | undefined {
    dir(id);
    const { text, untouched, moved } = read(id, inUse);
    if (untouched) return undefined;
    if (moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    return checkedText('正文', text);
  }

  const remove = (id: string) => rmSync(dir(id), { recursive: true });

  return { home, dir, ids, read, open, write, changedText, remove };
}
