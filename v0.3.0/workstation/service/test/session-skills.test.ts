// carries: v0.3.0/workstation/service/session-skills.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linkSessionSkills, skillIssue, skillTargets } from '../session-skills.ts';

/** A Bundle runtime layout: <state>/components/releases/<id>/station/skills/polyforge, and the service account's HOME. */
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const releases = join(root, 'state', 'components', 'releases');
  const home = join(root, 'home');
  await mkdir(home);
  async function release(id: string) {
    const skill = join(releases, id, 'station', 'skills', 'polyforge');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), `---\nname: polyforge\ndescription: ${id}\n---\n`);
    return skill;
  }
  const [claude, pi] = skillTargets(home);
  return { root, releases, home, release, claude, pi };
}

test('the skill is linked for Claude and Pi at their user-level skill directories, and a second start changes nothing', async t => {
  const { home, release, claude, pi } = await setup(t);
  assert.equal(claude, join(home, '.claude', 'skills', 'polyforge'));
  assert.equal(pi, join(home, '.pi', 'agent', 'skills', 'polyforge'));
  const skill = await release('11111111-1111-4111-8111-111111111111');
  assert.deepEqual(await linkSessionSkills({ skill, home }), [{ target: claude, outcome: 'linked' }, { target: pi, outcome: 'linked' }]);
  for (const target of [claude, pi]) {
    assert.equal(await readlink(target), skill);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), /name: polyforge/);
  }
  assert.equal((await lstat(join(home, '.claude'))).mode & 0o777, 0o700);
  assert.deepEqual(await linkSessionSkills({ skill, home }), [{ target: claude, outcome: 'current' }, { target: pi, outcome: 'current' }]);
  assert.equal(skillIssue(await linkSessionSkills({ skill, home }), home), undefined);
});

test('a Bundle switch moves the links to the new release, also when the old one was pruned', async t => {
  const { home, release, claude, pi } = await setup(t);
  const first = await release('11111111-1111-4111-8111-111111111111');
  const second = await release('22222222-2222-4222-8222-222222222222');
  await linkSessionSkills({ skill: first, home });
  assert.deepEqual(await linkSessionSkills({ skill: second, home }), [{ target: claude, outcome: 'linked' }, { target: pi, outcome: 'linked' }]);
  assert.equal(await readlink(claude), second);
  assert.equal(await readlink(pi), second);
  // The runtime prunes releases it no longer keeps: a dangling link of this workstation still moves.
  await rm(join(second, '..', '..', '..'), { recursive: true });
  const third = await release('33333333-3333-4333-8333-333333333333');
  assert.deepEqual((await linkSessionSkills({ skill: third, home })).map(link => link.outcome), ['linked', 'linked']);
  assert.equal(await readlink(claude), third);
  // No temporary link is left beside the targets.
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), ['polyforge']);
});

test("the operator's own entries are never replaced, and the settings note names them", async t => {
  const { root, home, release, claude, pi } = await setup(t);
  const skill = await release('11111111-1111-4111-8111-111111111111');
  // Claude: a copied directory; Pi: a link to a checkout outside the Bundle releases with the same tail.
  await mkdir(claude, { recursive: true });
  await writeFile(join(claude, 'SKILL.md'), 'operator copy\n');
  const own = join(root, 'checkout', 'abc', 'station', 'skills', 'polyforge');
  await mkdir(own, { recursive: true });
  await mkdir(join(pi, '..'), { recursive: true });
  await symlink(own, pi);
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links, [{ target: claude, outcome: 'kept' }, { target: pi, outcome: 'kept' }]);
  assert.equal(await readFile(join(claude, 'SKILL.md'), 'utf8'), 'operator copy\n');
  assert.equal(await readlink(pi), own);
  const note = skillIssue(links, home);
  assert.match(note ?? '', /~\/\.claude\/skills\/polyforge、~\/\.pi\/agent\/skills\/polyforge 已存在且不是工作站建立的链接/);

  // A link of this workstation that is not the skill directory itself (another file of a release) is the operator's too.
  await rm(pi);
  await symlink(join(skill, '..', '..', '..', 'web'), pi);
  assert.equal((await linkSessionSkills({ skill, home }))[1].outcome, 'kept');
});

test('a target the station cannot write is reported, and nothing happens without a bundled skill', async t => {
  const { root, home, release, claude, pi } = await setup(t);
  // `~/.pi/agent/skills` is a file, so the Pi link cannot be made; Claude still gets its link.
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'skills'), 'not a directory\n');
  const skill = await release('11111111-1111-4111-8111-111111111111');
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links, [{ target: claude, outcome: 'linked' }, { target: pi, outcome: 'failed' }]);
  assert.match(skillIssue(links, home) ?? '', /无法建立 ~\/\.pi\/agent\/skills\/polyforge/);

  // Run from source (no skills/ next to the service) or a release without the skill: no link, no note.
  const empty = join(root, 'empty-home');
  await mkdir(empty);
  const source = fileURLToPath(new URL('../skills/polyforge', import.meta.url));
  assert.equal(existsSync(join(source, 'SKILL.md')), false);
  assert.deepEqual(await linkSessionSkills({ skill: source, home: empty }), []);
  assert.deepEqual(await linkSessionSkills({ skill: join(root, 'missing', 'skills', 'polyforge'), home: empty }), []);
  assert.deepEqual(await readdir(empty), []);
});
