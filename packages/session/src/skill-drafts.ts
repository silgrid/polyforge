import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '@polyforge/contract';
import { writeFileAtomic } from '@polyforge/settings';
import { SKILL_DRAFT_RULES } from './adapters/session-rules.ts';

export const skillAuthoring: Agent = { id: 'skill-authoring', builtin: true, name: '编辑技能', note: '', prompt: SKILL_DRAFT_RULES, public: false };
const files = { text: 'skill.md', base: 'base.json' };

export type SkillBase = { text: string; version?: string };

export const skillDraftDir = (state: string, id: string) => join(state, 'skill-drafts', id);

export function draftIds(state: string): string[] {
  try { return readdirSync(join(state, 'skill-drafts')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function readDraftText(state: string, id: string): string | undefined {
  try { return readFileSync(join(skillDraftDir(state, id), files.text), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function readDraftBase(state: string, id: string): SkillBase | undefined {
  let text: string;
  try { text = readFileSync(join(skillDraftDir(state, id), files.base), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const base = JSON.parse(text) as SkillBase;
    return typeof base?.text === 'string' ? base : undefined;
  } catch {
    return undefined;
  }
}

export function openDraft(state: string, id: string, base: SkillBase): void {
  const dir = skillDraftDir(state, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dir, files.text), base.text);
  writeFileAtomic(join(dir, files.base), `${JSON.stringify(base, null, 2)}\n`);
}

export function writeDraftText(state: string, id: string, text: string): void {
  writeFileAtomic(join(skillDraftDir(state, id), files.text), text);
}

export function removeDraft(state: string, id: string): void {
  rmSync(skillDraftDir(state, id), { recursive: true, force: true });
}
