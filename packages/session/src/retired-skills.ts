/** 删掉的内置技能过渡转换：所有主机都过了这个版本后删。 */
import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ShareOrigin, SkillText } from '@polyforge/contract';
import { writeFileAtomic } from '@polyforge/settings';
import { parseObject, textIn } from './draft-files.ts';
import { skillAuthoring } from './skill-drafts.ts';
import type { SessionStore } from './store.ts';
import type { Versions } from './versions.ts';

type Kept = Versions<SkillText> & { origin?: ShareOrigin };
type Saved = Record<string, Kept>;
type BaseDraft = SkillText & { version?: string };

const retiredMeta: Readonly<Record<string, { name: string; when: string }>> = {
  'output-format': {
    name: '回复格式',
    when: "Apply to every owner-facing reply in a polyforge session. Owner-facing output discipline for a polyforge session's three surfaces: the session face (what the agent says back to the owner), the envelope face (the question card of a decision only the owner can take), and the panel face (the session agent restating a work item's status). Every rule is derived from five cognitive facts about attention and action; each surface carries a Bad/Good pair, and the skill ends with a pre-send first/last-line check and a whole-session persistence clause. It is independent of the polyforge routing skill and never touches it.",
  },
  'project-onboarding': {
    name: '接入项目',
    when: '项目接入：让一个代码仓库用上 Polyforge 的工作流。读它的 CI、脚本和 AGENTS.md，写好检查配置 `.polyforge/verify-scope.conf`，真跑一遍，给用户看过再提交；用户要的话，再写一份 `.polyforge/release-dev.md`，让集成检查全绿后自动发开发版。用户说「接入这个项目」「给这个仓库配检查」「这个项目的工单该跑哪些检查」「为什么每张票都跑全部检查」「健康检查说有仓库没写检查」「集成全绿后自动发开发版」，或「onboard this project」「set up its checks」时用。不触发：把项目绑定到工作空间（在「设置 › 工作空间」）；写或改工作流（lane-authoring 技能）；某张工单的一条检查失败了要修。',
  },
  'polyforge-feedback': {
    name: '反馈问题',
    when: '把 Polyforge 本身的问题或建议反馈给 Polyforge 维护者：收集版本、报错和日志，给用户看过、用户同意后，提成公开的 GitHub issue。Polyforge 是用户正在用的这个工具：它的网页、手机和 Mac 应用、主机、会话界面、工作流、工单、`pf` 命令和自带技能。用户说 Polyforge 有问题要反馈、报给维护者，或给 Polyforge 提建议时用（「这个有问题，帮我反馈一下」「告诉 Polyforge 的维护者」「report this to the Polyforge maintainers」），问自己提过的反馈在哪、有没有回复时也用。不触发：用户自己项目的代码、页面、测试或依赖有问题（「登录页有 bug，提个 issue」「修一下这个报错」），照常修或建票；模型答得不好；用户只是抱怨或问原因、没说要反馈，先帮他解决，最多提一句可以反馈。',
  },
};

export const retiredSkillIds = Object.keys(retiredMeta);

function readBase(file: string): BaseDraft | undefined {
  const raw = textIn(file);
  if (raw === undefined) return undefined;
  try { return parseObject('base.json', raw) as BaseDraft; }
  catch { return undefined; }
}

function hasPendingDraft(draftRoot: string, saved: Saved): boolean {
  return retiredSkillIds.some(id => {
    const dir = join(draftRoot, id);
    if (!existsSync(dir)) return false;
    return !existsSync(join(dir, 'skill.json')) || !Object.hasOwn(saved, id);
  });
}

function moveDraftChats(store: SessionStore, fromDir: string, toDir: string): void {
  for (const session of store.sessions.values()) {
    if (session.cwd === fromDir && session.agent?.id === skillAuthoring.id) {
      store.update(session, { cwd: toDir });
    }
  }
}

export function retireSavedSkills(
  saved: Saved,
  versionText: (kept: Kept, version: unknown) => SkillText,
): { changed: boolean; removed: string[]; oldInUse: Map<string, string | undefined> } {
  let changed = false;
  const removed: string[] = [];
  const oldInUse = new Map<string, string | undefined>();
  for (const id of retiredSkillIds) {
    if (!Object.hasOwn(saved, id)) continue;
    const kept = saved[id]!;
    if (kept.origin) continue;
    oldInUse.set(id, kept.using ? versionText(kept, kept.using).text : kept.official?.text);
    if (!kept.using) {
      delete saved[id];
      removed.push(id);
      changed = true;
      continue;
    }
    const meta = retiredMeta[id]!;
    const needsFill = Boolean(kept.versions?.some(item => !item.name || !item.when));
    const hasBuiltinFields = kept.official !== undefined || kept.seen !== undefined;
    if (!needsFill && !hasBuiltinFields) continue;
    const versions = kept.versions?.map(item => ({
      ...item,
      name: item.name || meta.name,
      when: item.when || meta.when,
    }));
    const { official: _official, seen: _seen, ...rest } = kept;
    saved[id] = { ...rest, ...(versions && { versions }) };
    changed = true;
  }
  return { changed, removed, oldInUse };
}

function migrateKeptDraft(dir: string, id: string, current: SkillText): void {
  const baseFile = join(dir, 'base.json');
  const metaFile = join(dir, 'skill.json');
  const fallback = retiredMeta[id]!;
  const name = current.name || fallback.name;
  const when = current.when || fallback.when;
  const base = readBase(baseFile);
  if (base !== undefined && (!base.name || !base.when)) {
    const nextBase = { ...base, name: base.name || name, when: base.when || when };
    writeFileAtomic(baseFile, `${JSON.stringify(nextBase, null, 2)}\n`);
  }
  writeFileAtomic(metaFile, `${JSON.stringify({ name, when }, null, 2)}\n`);
}

function migrateFreshDraft(draftRoot: string, dir: string, id: string, store: SessionStore): void {
  const baseFile = join(dir, 'base.json');
  const metaFile = join(dir, 'skill.json');
  rmSync(baseFile, { force: true });
  if (!existsSync(metaFile)) {
    const fallback = retiredMeta[id]!;
    writeFileAtomic(metaFile, `${JSON.stringify({ name: fallback.name, slug: id, when: fallback.when }, null, 2)}\n`);
  }
  const nextDir = join(draftRoot, randomUUID());
  renameSync(dir, nextDir);
  moveDraftChats(store, dir, nextDir);
}

function retireSkillDrafts(input: {
  draftRoot: string;
  saved: Saved;
  oldInUse: Map<string, string | undefined>;
  store: SessionStore;
  currentOf: (kept: Kept) => SkillText;
}): void {
  const { draftRoot, saved, oldInUse, store, currentOf } = input;
  for (const id of retiredSkillIds) {
    const dir = join(draftRoot, id);
    if (!existsSync(dir)) continue;
    const hasMeta = existsSync(join(dir, 'skill.json'));
    const kept = Object.hasOwn(saved, id);
    if (hasMeta && kept) continue;
    if (!hasMeta) {
      const text = textIn(join(dir, 'skill.md')) ?? '';
      const base = readBase(join(dir, 'base.json'));
      const oldText = oldInUse.get(id);
      const untouched = (oldText !== undefined && text === oldText) || (base !== undefined && text === base.text);
      if (untouched) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
    }
    if (kept) migrateKeptDraft(dir, id, currentOf(saved[id]!));
    else migrateFreshDraft(draftRoot, dir, id, store);
  }
}

export function settleRetiredSkills(input: {
  state: string;
  file: string;
  draftRoot: string;
  saved: Saved;
  raw: string | undefined;
  store: SessionStore;
  versionText: (kept: Kept, version: unknown) => SkillText;
  currentOf: (kept: Kept) => SkillText;
}): boolean {
  const { state, file, draftRoot, saved, raw, store, versionText, currentOf } = input;
  const { changed, removed, oldInUse } = retireSavedSkills(saved, versionText);
  const draftPending = hasPendingDraft(draftRoot, saved);
  if ((changed || draftPending) && raw !== undefined) {
    const backup = `${file}.bak`;
    if (!existsSync(backup)) writeFileAtomic(backup, raw);
  }
  if (draftPending) retireSkillDrafts({ draftRoot, saved, oldInUse, store, currentOf });
  for (const id of removed) rmSync(join(state, 'skills', id), { recursive: true, force: true });
  return changed || draftPending;
}
