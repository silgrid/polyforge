import { lstat, mkdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// The Bundle ships pf's routing skill (skills/polyforge of the commit that built bin/pf) inside the station tree:
// the image's Bundle runtime accepts only bin/, station/, web/ and workflows/ at the ZIP root. Linking it into the
// harnesses' user-level skill directories tells the workstation's Claude and Pi sessions when and how to run pf.
// Work-item steps never read these directories: pf runs Claude steps with --safe-mode and
// --disable-slash-commands, and Pi steps with --no-skills in a daemon-owned agent directory.

/**
 * The Bundle's skills the station links, by their place in the station tree (<release>/station/…): pf's routing skill,
 * the v0.2 import's, and the export's beside its script in migrate-v02 (lanes/D26-dist/MIG-UP/interface.md §4, 增量 2).
 * The link's name is the last part.
 */
const bundledSkills = ['skills/polyforge', 'skills/import-v02', 'migrate-v02/skills/export-v02'];

export type SkillLink = {
  /** `~/.claude/skills/polyforge` (Claude Code) or `~/.pi/agent/skills/polyforge` (Pi's default agent directory). */
  target: string;
  /**
   * linked: created, or moved from another Bundle release to this one; current: already this one;
   * kept: the operator's own entry (a directory, a file or a link elsewhere), left untouched; failed: not written.
   */
  outcome: 'linked' | 'current' | 'kept' | 'failed';
};

export function skillTargets(home: string, name = 'polyforge'): string[] {
  return [join(home, '.claude', 'skills', name), join(home, '.pi', 'agent', 'skills', name)];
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
  if (existing !== undefined && !ours(existing)) return 'kept';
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
 * Links each bundled skill beside `skill` (this station's copy of the polyforge skill, <release>/station/skills/polyforge)
 * at each target that is missing or still points at another Bundle release. A skill that is absent is skipped (the
 * service runs from source, or a release without it). Run at every station start: a Bundle switch starts the station of
 * the new release, which moves the links to its own copy.
 */
export async function linkSessionSkills({ skill, home }: { skill: string; home: string }): Promise<SkillLink[]> {
  const station = resolve(skill, '..', '..');
  const results: SkillLink[] = [];
  for (const place of bundledSkills) {
    const source = join(station, place);
    try {
      if (!(await lstat(join(source, 'SKILL.md'))).isFile()) continue;
    } catch { continue; }
    for (const target of skillTargets(home, basename(place))) {
      results.push({ target, outcome: await linkOne(source, target, link => bundleLink(station, place, link)) });
    }
  }
  return results;
}

/** The settings page's note for targets the station did not link; undefined when every link is in place. */
export function skillIssue(links: readonly SkillLink[], home: string): string | undefined {
  const shown = (target: string) => `~/${relative(home, target)}`;
  const kept = links.filter(link => link.outcome === 'kept').map(link => shown(link.target));
  const failed = links.filter(link => link.outcome === 'failed').map(link => shown(link.target));
  const notes = [
    kept.length ? `${kept.join('、')} 已存在且非主机建立，会话将使用其中的 skill；移走后重启主机即可改用内置版本。` : '',
    failed.length ? `无法建立 ${failed.join('、')}，会话暂无其中的 skill。` : '',
  ].filter(Boolean);
  return notes.length ? notes.join(' ') : undefined;
}
