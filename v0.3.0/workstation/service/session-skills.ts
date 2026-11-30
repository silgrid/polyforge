import { lstat, mkdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// The Bundle ships pf's routing skill (skills/polyforge of the commit that built bin/pf) inside the station tree:
// the image's Bundle runtime accepts only bin/, station/, web/ and workflows/ at the ZIP root. Linking it into the
// harnesses' user-level skill directories tells the workstation's Claude and Pi sessions when and how to run pf.
// Work-item steps never read these directories: pf runs Claude steps with --safe-mode and
// --disable-slash-commands, and Pi steps with --no-skills in a daemon-owned agent directory.

/** Where the station keeps the skill, relative to its Bundle release directory. */
const releaseSkill = ['station', 'skills', 'polyforge'];

export type SkillLink = {
  /** `~/.claude/skills/polyforge` (Claude Code) or `~/.pi/agent/skills/polyforge` (Pi's default agent directory). */
  target: string;
  /**
   * linked: created, or moved from another Bundle release to this one; current: already this one;
   * kept: the operator's own entry (a directory, a file or a link elsewhere), left untouched; failed: not written.
   */
  outcome: 'linked' | 'current' | 'kept' | 'failed';
};

export function skillTargets(home: string): string[] {
  return [join(home, '.claude', 'skills', 'polyforge'), join(home, '.pi', 'agent', 'skills', 'polyforge')];
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) ? rel.split(sep) : undefined;
}

/**
 * A link this workstation made: it points at the skill of some release next to the current one
 * (<releases>/<id>/station/skills/polyforge), possibly one the runtime has since pruned.
 */
function bundleLink(skill: string, link: string): boolean {
  const releases = resolve(skill, '..', '..', '..', '..');
  const parts = inside(releases, link);
  return parts?.length === releaseSkill.length + 1 && releaseSkill.every((part, index) => parts[index + 1] === part);
}

async function linkOne(skill: string, target: string): Promise<SkillLink['outcome']> {
  let existing: string | undefined;
  try {
    const info = await lstat(target);
    if (!info.isSymbolicLink()) return 'kept';
    existing = resolve(dirname(target), await readlink(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'failed';
  }
  if (existing === skill) return 'current';
  if (existing !== undefined && !bundleLink(skill, existing)) return 'kept';
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (existing === undefined) {
      await symlink(skill, target);
    } else {
      // Replace the old Bundle's link in one step; rename never replaces a directory someone put there meanwhile.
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

/**
 * Links `skill` (this station's copy, <release>/station/skills/polyforge) at each target that is missing or still points
 * at another Bundle release. Nothing happens when the skill is absent (the service runs from source). Run at every station start: a Bundle switch starts the station of
 * the new release, which moves the links to its own copy.
 */
export async function linkSessionSkills({ skill, home }: { skill: string; home: string }): Promise<SkillLink[]> {
  try {
    if (!(await lstat(join(skill, 'SKILL.md'))).isFile()) return [];
  } catch { return []; }
  const results: SkillLink[] = [];
  for (const target of skillTargets(home)) results.push({ target, outcome: await linkOne(skill, target) });
  return results;
}

/** The settings page's note for targets the station did not link; undefined when every link is in place. */
export function skillIssue(links: readonly SkillLink[], home: string): string | undefined {
  const shown = (target: string) => `~/${relative(home, target)}`;
  const kept = links.filter(link => link.outcome === 'kept').map(link => shown(link.target));
  const failed = links.filter(link => link.outcome === 'failed').map(link => shown(link.target));
  const notes = [
    kept.length ? `${kept.join('、')} 已存在且不是工作站建立的链接，工作站未替换：会话使用其中的 skill，而不是当前 Bundle 附带的 polyforge skill。移走后重启工作站即可改用 Bundle 的版本。` : '',
    failed.length ? `工作站无法建立 ${failed.join('、')}，会话暂时没有 polyforge skill。` : '',
  ].filter(Boolean);
  return notes.length ? notes.join(' ') : undefined;
}
