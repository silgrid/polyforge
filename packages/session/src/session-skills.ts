import { lstat, mkdir, readlink, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isWithin } from './pi-extensions/common.ts';

export const bundledSkills = ['skills/polyforge', 'skills/output-format', 'skills/lane-authoring', 'skills/ticket-talk', 'skills/polyforge-feedback', 'skills/project-onboarding', 'skills/agent-authoring'];

export type SkillLink = {
  target: string;
  outcome: 'linked' | 'current' | 'kept' | 'failed';
  why?: string;
};

export function skillTargets(home: string, name = 'polyforge'): string[] {
  return [join(home, '.claude', 'skills', name), join(home, '.pi', 'agent', 'skills', name), agySkillTarget(home, name)];
}

export const agySkillDirectory = '.agents/skills';
export function agySkillTarget(home: string, name = 'polyforge'): string {
  return join(home, agySkillDirectory, name);
}

function bundleLink(station: string, place: string, link: string): boolean {
  const releases = resolve(station, '..', '..');
  const parts = relative(releases, link).split(sep);
  const expected = ['station', ...place.split('/')];
  return isWithin(releases, link) && parts.length === expected.length + 1 && expected.every((part, index) => parts[index + 1] === part);
}

const dangling = (target: string) => stat(target).then(() => false, error => (error as NodeJS.ErrnoException).code === 'ENOENT');

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

async function linkOne(skill: string, target: string, ours: (link: string) => boolean): Promise<Omit<SkillLink, 'target'>> {
  let existing: string | undefined;
  try {
    const info = await lstat(target);
    if (!info.isSymbolicLink()) return { outcome: 'kept' };
    existing = resolve(dirname(target), await readlink(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { outcome: 'failed', why: reasonOf(error) };
  }
  if (existing === skill) return { outcome: 'current' };
  if (existing !== undefined && !ours(existing) && !await dangling(target)) return { outcome: 'kept' };
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (existing === undefined) {
      await symlink(skill, target);
    } else {
      const temporary = `${target}.pf-${randomUUID()}`;
      await symlink(skill, temporary);
      try { await rename(temporary, target); }
      catch (error) { await rm(temporary, { force: true }); throw error; }
    }
    return { outcome: 'linked' };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? { outcome: 'kept' } : { outcome: 'failed', why: reasonOf(error) };
  }
}

async function unlinkOurs(target: string, ours: (link: string) => boolean) {
  try {
    if (!(await lstat(target)).isSymbolicLink()) return;
    if (ours(resolve(dirname(target), await readlink(target)))) await unlink(target);
  } catch {}
}

/** A service run from source has no bundled skill: it must not remove the Bundle's links either. */
export async function linkSessionSkills({ skill, home, state, changed = [] }: {
  skill: string;
  home: string;
  state?: string;
  changed?: string[];
}): Promise<SkillLink[]> {
  const station = resolve(skill, '..', '..');
  const results: SkillLink[] = [];
  for (const place of bundledSkills) {
    const name = basename(place);
    const shippedAt = join(station, place);
    const changedAt = state && resolve(state, 'skills', name);
    const ours = (link: string) => bundleLink(station, place, link) || link === changedAt;
    const targets = skillTargets(home, name);
    let shipped = false;
    try { shipped = (await lstat(join(shippedAt, 'SKILL.md'))).isFile(); } catch {}
    const source = changedAt && changed.includes(name) ? changedAt : shipped && shippedAt;
    if (!source) {
      for (const target of targets) await unlinkOurs(target, ours);
      continue;
    }
    for (const target of targets) results.push({ target, ...await linkOne(source, target, ours) });
  }
  return results;
}

export type SkillProblem = { skill: string; place: string; outcome: 'kept' | 'failed'; why?: string };

export function skillProblems(links: readonly SkillLink[], home: string): SkillProblem[] {
  return links.flatMap(({ target, outcome, why }) => outcome === 'kept' || outcome === 'failed'
    ? [{ skill: basename(target), place: `~/${relative(home, dirname(target))}`, outcome, ...(why && { why }) }] : []);
}
