/** Delete once every host is past this release. */
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, AgentHandover, AgentPicks, AgentText, ShareOrigin } from '@polyforge/contract';
import { object as record } from '@polyforge/contract';
import { writeFileAtomic } from '@polyforge/settings';
import type { Versions } from './versions.ts';

type Settings = {
  picks?: AgentPicks;
  callable?: boolean;
  public?: boolean;
  duty?: Record<string, string>;
  handover?: AgentHandover;
  handoverSince?: number;
};
export type OwnAgentRow = Pick<Agent, 'id' | 'name'> & AgentText & Settings & { origin?: ShareOrigin };
export type BuiltinAgentRow = Partial<AgentText> & Settings;
export type MigrationMark = { retiredBuiltins?: boolean };

type RetiredBuiltin = { id: string; name: string; callable?: boolean; picks?: AgentPicks };
const look: AgentPicks = { access: 'look' };
const retiredBuiltins: readonly RetiredBuiltin[] = [
  { id: 'coder', name: '写代码', callable: true },
  { id: 'review', name: '代码审查', callable: true, picks: look },
  { id: 'plan-review', name: '审方案', callable: true, picks: look },
  { id: 'debug', name: '排查问题', callable: true, picks: look },
  { id: 'docs', name: '写文档' },
];

type Helpers = {
  textOf: (text: AgentText) => AgentText;
  sameText: (left: AgentText, right: AgentText) => boolean;
  versionText: (kept: Versions<AgentText>, version: string) => AgentText;
  renewed: (picks: AgentPicks) => AgentPicks;
};

function retiredText(
  row: BuiltinAgentRow | undefined,
  kept: Versions<AgentText> | undefined,
  helpers: Helpers,
): AgentText | undefined {
  if (kept?.using !== undefined) {
    try { return helpers.versionText(kept, kept.using); } catch {}
  }
  if (kept?.official) return helpers.textOf(kept.official);
  if (!row?.prompt) return undefined;
  return helpers.textOf({
    note: row.note ?? '',
    prompt: row.prompt,
    ...(row.opening && { opening: row.opening }),
    ...(row.openings && { openings: row.openings }),
  });
}

function retiredOwnRow(
  retired: RetiredBuiltin,
  text: AgentText,
  row: BuiltinAgentRow | undefined,
  renewed: Helpers['renewed'],
): OwnAgentRow {
  const picks = row?.picks !== undefined ? renewed(row.picks) : retired.picks ? { ...retired.picks } : {};
  const callable = row?.callable !== undefined ? row.callable : retired.callable;
  return {
    id: retired.id,
    name: retired.name,
    ...text,
    picks,
    ...(callable && { callable: true }),
    ...(row?.public !== undefined && { public: row.public }),
    ...(row?.duty && { duty: { ...row.duty } }),
    ...(row?.handover && { handover: { ...row.handover } }),
    ...(row?.handoverSince !== undefined && { handoverSince: row.handoverSince }),
  };
}

export function migrateRetiredBuiltins(
  builtin: Record<string, BuiltinAgentRow>,
  own: OwnAgentRow[],
  versions: Record<string, Versions<AgentText>>,
  helpers: Helpers,
): { moved: OwnAgentRow[]; nextVersions: Record<string, Versions<AgentText>> } {
  const nextVersions: Record<string, Versions<AgentText>> = { ...versions };
  const moved: OwnAgentRow[] = [];
  for (const retired of retiredBuiltins) {
    if (own.some(agent => agent.id === retired.id)) continue;
    const kept = versions[retired.id];
    const text = retiredText(builtin[retired.id], kept, helpers);
    if (!text) continue;
    moved.push(retiredOwnRow(retired, text, builtin[retired.id], helpers.renewed));
    if (kept) {
      nextVersions[retired.id] = {
        ...(kept.using && { using: kept.using }),
        ...(kept.versions && { versions: kept.versions }),
      };
    }
  }
  return { moved, nextVersions };
}

export function copyRetiredDraft(
  state: string,
  id: string,
  agent: AgentText,
  version: string | undefined,
  sameText: Helpers['sameText'],
): void {
  const src = join(state, 'builtin-drafts', id);
  const dst = join(state, 'agent-drafts', id);
  if (!existsSync(src) || existsSync(dst)) return;
  mkdirSync(join(state, 'agent-drafts'), { recursive: true, mode: 0o700 });
  cpSync(src, dst, { recursive: true });
  if (!version) return;
  const basePath = join(dst, 'base.json');
  if (!existsSync(basePath)) return;
  try {
    const base = record(JSON.parse(readFileSync(basePath, 'utf8')));
    const matches = base && base.version === undefined && typeof base.prompt === 'string' && typeof base.note === 'string';
    if (matches && sameText(base as AgentText, agent)) {
      writeFileAtomic(basePath, `${JSON.stringify({ ...base, version }, null, 2)}\n`);
    }
  } catch {}
}
