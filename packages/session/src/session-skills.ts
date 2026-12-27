import { lstat, mkdir, readlink, rename, rm, stat, symlink, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Claude and Pi discover the same station skills through their user-level skill directories.
// Work-item steps never read these directories: pf runs Claude steps with --safe-mode and
// --disable-slash-commands, and Pi steps with --no-skills in a daemon-owned agent directory.

const bundledSkills = ['skills/polyforge', 'skills/output-format', 'skills/lane-authoring', 'skills/ticket-talk', 'skills/polyforge-feedback', 'skills/project-onboarding'];

export type SkillLink = {
  /** `~/.claude/skills/polyforge` (Claude Code) or `~/.pi/agent/skills/polyforge` (Pi's default agent directory). */
  target: string;
  /**
   * linked: created, or moved here from another Bundle release or a missing target; current: already this
   * one; kept: the operator's own entry (a directory, a file or a link that resolves elsewhere), left untouched;
   * failed: not written.
   */
  outcome: 'linked' | 'current' | 'kept' | 'failed';
};

export function skillTargets(home: string, name = 'polyforge'): string[] {
  return [join(home, '.claude', 'skills', name), join(home, '.pi', 'agent', 'skills', name), agySkillTarget(home, name)];
}

/** Antigravity's user-level skill directory. */
export const agySkillDirectory = '.agents/skills';
/** The target path for an Antigravity skill. */
export function agySkillTarget(home: string, name = 'polyforge'): string {
  return join(home, agySkillDirectory, name);
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) ? rel.split(sep) : undefined;
}

/**
 * A link this workstation made: it points at the same skill (`place` in the station tree) of some release next to the
 * current one (<releases>/<id>/station/<place>), possibly one the runtime has since pruned.
 */
function bundleLink(station: string, place: string, link: string): boolean {
  const releases = resolve(station, '..', '..');
  const parts = inside(releases, link);
  const expected = ['station', ...place.split('/')];
  return parts?.length === expected.length + 1 && expected.every((part, index) => parts[index + 1] === part);
}

/** A link to a place that does not exist (an older installation's removed release) serves no session. */
const dangling = (target: string) => stat(target).then(() => false, error => (error as NodeJS.ErrnoException).code === 'ENOENT');

async function linkOne(skill: string, target: string, ours: (link: string) => boolean): Promise<SkillLink['outcome']> {
  let existing: string | undefined;
  try {
    const info = await lstat(target);
    if (!info.isSymbolicLink()) return 'kept';
    existing = resolve(dirname(target), await readlink(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'failed';
  }
  if (existing === skill) return 'current';
  if (existing !== undefined && !ours(existing) && !await dangling(target)) return 'kept';
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (existing === undefined) {
      await symlink(skill, target);
    } else {
      // Replace the old link in one step; rename never replaces a directory someone put there meanwhile.
      const temporary = `${target}.pf-${randomUUID()}`;
      await symlink(skill, temporary);
      try { await rename(temporary, target); }
      catch (error) { await rm(temporary, { force: true }); throw error; }
    }
    return 'linked';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'kept' : 'failed';
  }
}

/** Removes TARGET when it is a link this workstation made (`ours`); anything else, or a failure, leaves it as it is. */
async function unlinkOurs(target: string, ours: (link: string) => boolean) {
  try {
    if (!(await lstat(target)).isSymbolicLink()) return;
    if (ours(resolve(dirname(target), await readlink(target)))) await unlink(target);
  } catch { /* nothing there, or not removable: the session keeps what it has */ }
}

/**
 * Links each bundled skill beside `skill` (this station's copy of the polyforge skill, <release>/station/skills/polyforge)
 * at each target that is missing, dangling or still points at another Bundle release. A skill this release does not ship takes
 * away the links this workstation made for it (into another release, possibly pruned); the operator's own entries stay.
 * A service run from source has no bundled skill and links nothing; the Bundle's links are not of its tree, so it
 * removes nothing either. Run at every station start: a Bundle switch starts the station of the new release, which
 * moves the links to its own copy. Only the links in place are reported.
 */
export async function linkSessionSkills({ skill, home }: { skill: string; home: string }): Promise<SkillLink[]> {
  const station = resolve(skill, '..', '..');
  const results: SkillLink[] = [];
  for (const place of bundledSkills) {
    const source = join(station, place);
    const ours = (link: string) => bundleLink(station, place, link);
    const targets = skillTargets(home, basename(place));
    let shipped = false;
    try { shipped = (await lstat(join(source, 'SKILL.md'))).isFile(); } catch { /* not in this release */ }
    if (!shipped) {
      for (const target of targets) await unlinkOurs(target, ours);
      continue;
    }
    for (const target of targets) results.push({ target, outcome: await linkOne(source, target, ours) });
  }
  return results;
}

export type SkillProblem = { skill: string; place: string; outcome: 'kept' | 'failed' };

/** 健康检查's row (health-view.ts): the skills, and their directories under `~`, that are not this release's. */
export function skillProblems(links: readonly SkillLink[], home: string): SkillProblem[] {
  return links.flatMap(({ target, outcome }) => outcome === 'kept' || outcome === 'failed'
    ? [{ skill: basename(target), place: `~/${relative(home, dirname(target))}`, outcome }] : []);
}
