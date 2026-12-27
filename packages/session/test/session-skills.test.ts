// carries: packages/session/src/session-skills.ts, skills/lane-authoring/SKILL.md, skills/ticket-talk/SKILL.md, skills/polyforge-feedback/SKILL.md, skills/project-onboarding/SKILL.md, docs/reference/config.md, skills/polyforge/SKILL.md
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agySkillDirectory, agySkillTarget, linkSessionSkills, skillProblems, skillTargets } from '../src/session-skills.ts';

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
  const [claude, pi, agy] = skillTargets(home);
  return { root, releases, home, release, claude, pi, agy };
}

/** The release's output-format skill (skills/output-format of the commit that built bin/pf), beside its polyforge skill. */
async function outputFormat(skill: string) {
  const dir = join(skill, '..', 'output-format');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), '---\nname: output-format\ndescription: fixture\n---\n');
  return dir;
}

test('the skill is linked for Claude, Pi and Antigravity at their user-level skill directories, and a second start changes nothing', async t => {
  const { home, release, claude, pi, agy } = await setup(t);
  assert.equal(claude, join(home, '.claude', 'skills', 'polyforge'));
  assert.equal(pi, join(home, '.pi', 'agent', 'skills', 'polyforge'));
  assert.equal(agy, join(home, '.agents', 'skills', 'polyforge'));
  const skill = await release('11111111-1111-4111-8111-111111111111');
  assert.deepEqual(await linkSessionSkills({ skill, home }), [claude, pi, agy].map(target => ({ target, outcome: 'linked' })));
  for (const target of [claude, pi, agy]) {
    assert.equal(await readlink(target), skill);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), /name: polyforge/);
  }
  assert.equal((await lstat(join(home, '.claude'))).mode & 0o777, 0o700);
  assert.deepEqual(await linkSessionSkills({ skill, home }), [claude, pi, agy].map(target => ({ target, outcome: 'current' })));
  assert.deepEqual(skillProblems(await linkSessionSkills({ skill, home }), home), []);
});

test('Claude and Pi discover the same lane-authoring skill shipped by the Pi package', async t => {
  const { home, release } = await setup(t);
  const skill = await release('authoring');
  const source = new URL('../../../skills/lane-authoring/SKILL.md', import.meta.url);
  const dir = join(skill, '..', 'lane-authoring');
  await mkdir(dir);
  await writeFile(join(dir, 'SKILL.md'), await readFile(source));
  await linkSessionSkills({ home, skill });
  for (const base of ['.claude/skills', '.pi/agent/skills', '.agents/skills']) {
    const target = join(home, base, 'lane-authoring');
    assert.equal(await readlink(target), dir);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), /^---\nname: lane-authoring\ndescription: .+\n---\n/);
  }
  const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.pi.skills.includes('./skills/lane-authoring'));
});

test('a Bundle switch moves the links to the new release, also when the old one was pruned', async t => {
  const { home, release, claude, pi, agy } = await setup(t);
  const first = await release('11111111-1111-4111-8111-111111111111');
  const second = await release('22222222-2222-4222-8222-222222222222');
  await linkSessionSkills({ skill: first, home });
  assert.deepEqual(await linkSessionSkills({ skill: second, home }), [claude, pi, agy].map(target => ({ target, outcome: 'linked' })));
  assert.equal(await readlink(claude), second);
  assert.equal(await readlink(pi), second);
  assert.equal(await readlink(agy), second);
  // The runtime prunes releases it does not keep: a dangling link of this workstation still moves.
  await rm(join(second, '..', '..', '..'), { recursive: true });
  const third = await release('33333333-3333-4333-8333-333333333333');
  assert.deepEqual((await linkSessionSkills({ skill: third, home })).map(link => link.outcome), ['linked', 'linked', 'linked']);
  assert.equal(await readlink(claude), third);
  // No temporary link is left beside the targets.
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), ['polyforge']);
});

test('a link whose target does not exist, as an older installation left it, is replaced; one that resolves elsewhere stays', async t => {
  const { root, home, release, claude, pi, agy } = await setup(t);
  const skill = await release('11111111-1111-4111-8111-111111111111');
  const gone = join(root, 'older', 'components', 'releases', 'abc', 'station', 'skills', 'polyforge');
  const own = join(root, 'checkout');
  await mkdir(own);
  for (const [target, link] of [[claude, gone], [pi, '../nowhere'], [agy, own]] as const) {
    await mkdir(join(target, '..'), { recursive: true });
    await symlink(link, target);
  }
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links.map(link => link.outcome), ['linked', 'linked', 'kept']);
  assert.deepEqual([await readlink(claude), await readlink(pi), await readlink(agy)], [skill, skill, own]);
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), ['polyforge']);
});

test("the operator's own entries are never replaced, and the health check gets them", async t => {
  const { root, home, release, claude, pi, agy } = await setup(t);
  const skill = await release('11111111-1111-4111-8111-111111111111');
  // Claude: a copied directory; Pi: a link to a checkout outside the Bundle releases with the same tail.
  await mkdir(claude, { recursive: true });
  await writeFile(join(claude, 'SKILL.md'), 'operator copy\n');
  const own = join(root, 'checkout', 'abc', 'station', 'skills', 'polyforge');
  await mkdir(own, { recursive: true });
  await mkdir(join(pi, '..'), { recursive: true });
  await symlink(own, pi);
  await mkdir(join(agy, '..'), { recursive: true });
  await symlink(own, agy);
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links, [claude, pi, agy].map(target => ({ target, outcome: 'kept' })));
  assert.equal(await readFile(join(claude, 'SKILL.md'), 'utf8'), 'operator copy\n');
  assert.equal(await readlink(pi), own);
  assert.deepEqual(skillProblems(links, home), ['~/.claude/skills', '~/.pi/agent/skills', '~/.agents/skills']
    .map(place => ({ skill: 'polyforge', place, outcome: 'kept' })));

  // A link of this workstation that is not the skill directory itself (another file of a release) is the operator's too.
  const web = join(skill, '..', '..', '..', 'web');
  await mkdir(web);
  await rm(pi);
  await symlink(web, pi);
  assert.equal((await linkSessionSkills({ skill, home }))[1].outcome, 'kept');
});

test('a target the station cannot write is reported, and nothing happens without a bundled skill', async t => {
  const { root, home, release, claude, pi, agy } = await setup(t);
  // `~/.pi/agent/skills` is a file, so the Pi link cannot be made; Claude still gets its link.
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'skills'), 'not a directory\n');
  const skill = await release('11111111-1111-4111-8111-111111111111');
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links, [{ target: claude, outcome: 'linked' }, { target: pi, outcome: 'failed' }, { target: agy, outcome: 'linked' }]);
  assert.deepEqual(skillProblems(links, home), [{ skill: 'polyforge', place: '~/.pi/agent/skills', outcome: 'failed' }]);

  // Run from source (no skills/ next to the service) or a release without the skill: no link, no note.
  const empty = join(root, 'empty-home');
  await mkdir(empty);
  const source = fileURLToPath(new URL('../skills/polyforge', import.meta.url));
  assert.equal(existsSync(join(source, 'SKILL.md')), false);
  assert.deepEqual(await linkSessionSkills({ skill: source, home: empty }), []);
  assert.deepEqual(await linkSessionSkills({ skill: join(root, 'missing', 'skills', 'polyforge'), home: empty }), []);
  assert.deepEqual(await readdir(empty), []);
});

test('the output-format skill is linked beside the routing skill, moves with a Bundle switch and goes with a release without it', async t => {
  const { home, release, claude, pi, agy } = await setup(t);
  const [claudeFormat, piFormat, agyFormat] = skillTargets(home, 'output-format');
  assert.equal(claudeFormat, join(home, '.claude', 'skills', 'output-format'));
  assert.equal(piFormat, join(home, '.pi', 'agent', 'skills', 'output-format'));
  assert.equal(agyFormat, join(home, '.agents', 'skills', 'output-format'));
  const first = await release('11111111-1111-4111-8111-111111111111');
  const firstFormat = await outputFormat(first);
  const all = [claude, pi, agy, claudeFormat, piFormat, agyFormat];
  assert.deepEqual(await linkSessionSkills({ skill: first, home }), all.map(target => ({ target, outcome: 'linked' })));
  for (const target of [claudeFormat, piFormat, agyFormat]) {
    assert.equal(await readlink(target), firstFormat);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), /name: output-format/);
  }
  assert.deepEqual((await linkSessionSkills({ skill: first, home })).map(link => link.outcome), Array(6).fill('current'));

  // Upgrade: the next release's station moves both skills' links to its own copies.
  const second = await release('22222222-2222-4222-8222-222222222222');
  const secondFormat = await outputFormat(second);
  assert.deepEqual(await linkSessionSkills({ skill: second, home }), all.map(target => ({ target, outcome: 'linked' })));
  assert.equal(await readlink(claudeFormat), secondFormat);
  assert.equal(await readlink(piFormat), secondFormat);
  assert.equal(await readlink(agyFormat), secondFormat);

  // A release that stops shipping it takes this workstation's links away, also dangling ones into a pruned release;
  // the routing skill's links move as before and nothing is left beside them.
  await rm(join(second, '..', '..', '..'), { recursive: true });
  const third = await release('33333333-3333-4333-8333-333333333333');
  assert.deepEqual(await linkSessionSkills({ skill: third, home }), [claude, pi, agy].map(target => ({ target, outcome: 'linked' })));
  for (const target of [claudeFormat, piFormat, agyFormat]) await assert.rejects(lstat(target), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), ['polyforge']);
  assert.deepEqual(await readdir(join(home, '.pi', 'agent', 'skills')), ['polyforge']);
  assert.deepEqual(await readdir(join(home, '.agents', 'skills')), ['polyforge']);
  // The next release that ships it links it again.
  const fourth = await release('44444444-4444-4444-8444-444444444444');
  const fourthFormat = await outputFormat(fourth);
  assert.deepEqual(await linkSessionSkills({ skill: fourth, home }), all.map(target => ({ target, outcome: 'linked' })));
  assert.equal(await readlink(claudeFormat), fourthFormat);
});

test("an operator's own output-format skill is kept, named for the health check, and left alone by a release without it", async t => {
  const { root, home, release } = await setup(t);
  const [claudeFormat, piFormat, agyFormat] = skillTargets(home, 'output-format');
  const skill = await release('11111111-1111-4111-8111-111111111111');
  await outputFormat(skill);
  // Claude: the operator's own copy; Pi: a link to the operator's checkout of the skill.
  await mkdir(claudeFormat, { recursive: true });
  await writeFile(join(claudeFormat, 'SKILL.md'), 'operator copy\n');
  const own = join(root, 'checkout', 'skills', 'output-format');
  await mkdir(own, { recursive: true });
  await mkdir(join(piFormat, '..'), { recursive: true });
  await symlink(own, piFormat);
  await mkdir(join(agyFormat, '..'), { recursive: true });
  await symlink(own, agyFormat);
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links.slice(3), [{ target: claudeFormat, outcome: 'kept' }, { target: piFormat, outcome: 'kept' }, { target: agyFormat, outcome: 'kept' }]);
  assert.deepEqual(skillProblems(links, home).map(({ skill: name, outcome }) => [name, outcome]), Array(3).fill(['output-format', 'kept']));

  const without = await release('22222222-2222-4222-8222-222222222222');
  await linkSessionSkills({ skill: without, home });
  assert.equal(await readFile(join(claudeFormat, 'SKILL.md'), 'utf8'), 'operator copy\n');
  assert.equal(await readlink(piFormat), own);
  assert.equal(await readlink(agyFormat), own);
});

test('Antigravity skills are linked under ~/.agents/skills beside Claude and Pi', async t => {
  const { home, release, agy } = await setup(t);
  const skill = await release('agy-public');
  assert.equal(agySkillDirectory, '.agents/skills');
  assert.equal(agySkillTarget(home), agy);
  assert.deepEqual(skillTargets(home), [join(home, '.claude', 'skills', 'polyforge'), join(home, '.pi', 'agent', 'skills', 'polyforge'), agy]);
  await linkSessionSkills({ skill, home });
  assert.equal(await readlink(agy), skill);
});

for (const name of ['ticket-talk', 'polyforge-feedback', 'project-onboarding']) test(`the ${name} skill is linked for Claude, Pi and Antigravity at their user-level skill directories`, async t => {
  const { home, release } = await setup(t);
  const skill = await release('talk');
  const dir = join(skill, '..', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n`);
  await linkSessionSkills({ skill, home });
  for (const base of ['.claude/skills', '.pi/agent/skills', '.agents/skills']) {
    const target = join(home, base, name);
    assert.equal(await readlink(target), dir);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
  }
});

test('feedback has one skill, and it submits only after showing the report', async () => {
  const skills = fileURLToPath(new URL('../../../skills/', import.meta.url));
  const read = (rel: string) => readFile(join(skills, rel), 'utf8');
  const description = (text: string) => /^description: (.+)$/m.exec(text)![1];

  const routing = await read('polyforge/SKILL.md');
  assert.doesNotMatch(description(routing), /feedback/);
  assert.match(routing, /`skills\/polyforge-feedback\/SKILL\.md`/);
  assert.equal(existsSync(join(skills, 'polyforge', 'verbs', 'feedback.md')), false);
  for (const file of await readdir(skills, { recursive: true })) {
    if (file.endsWith('.md')) assert.ok(!(await read(file)).includes('verbs/feedback.md'), `${file} names the removed verbs/feedback.md`);
  }

  const skill = await read('polyforge-feedback/SKILL.md');
  assert.ok(description(skill).length <= 1024);
  for (const words of ['帮我反馈一下', '不触发：用户自己项目']) assert.ok(description(skill).includes(words), words);
  const submits = [...skill.matchAll(/pf feedback issue [^`\n]*--submit/g)];
  assert.equal(submits.length, 1);
  const shown = skill.search(/^## .*给用户看/m);
  assert.ok(shown > 0 && shown < submits[0].index, 'the submit command comes after 给用户看');
});

test('the onboarding skill plans before it asks and submits after', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
  const skill = await read('skills/project-onboarding/SKILL.md');
  const description = /^description: (.+)$/m.exec(skill)![1];
  assert.ok(description.length <= 1024);
  for (const words of ['接入这个项目', '不触发']) assert.ok(description.includes(words), words);
  assert.match(await read('skills/polyforge/SKILL.md'), /接入这个项目.*`skills\/project-onboarding\/SKILL\.md`/);

  const shown = skill.search(/^## .*给用户看/m);
  const planned = skill.indexOf('pf step plan --base');
  const submits = [...skill.matchAll(/pf submit /g)].map(match => match.index);
  assert.ok(planned > 0 && planned < shown, 'the plan is computed before 给用户看');
  assert.ok(submits.length > 0 && submits.every(at => at > shown), 'pf submit comes after 给用户看');

  const declared = new Set([...(await read('docs/reference/config.md')).matchAll(/^\| `([a-z_0-9]+)` \|/gm)].map(match => match[1]));
  const keys = new Set([...skill.matchAll(/`([a-z_0-9]+)=/g)].map(match => match[1]));
  for (const key of ['fast_gate', 'scoped_command', 'full_command', 'host_requires', 'stack']) assert.ok(keys.has(key), key);
  assert.deepEqual([...keys].filter(key => !declared.has(key)), [], 'every key is in docs/reference/config.md');
  assert.ok(skill.includes('`目录/*`'), 'how a directory is written');
});

test('every skill under skills/ is listed in the runtime, packaging, build, release and test-fixture lists', async () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const read = (rel: string) => readFile(join(repo, rel), 'utf8');
  const skillRoot = join(repo, 'skills');
  const names: string[] = [];
  for (const item of await readdir(skillRoot, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    if (await readFile(join(skillRoot, item.name, 'SKILL.md'), 'utf8').then(() => true, () => false)) names.push(item.name);
  }
  names.sort();
  assert.ok(names.includes('ticket-talk'), 'skills/ticket-talk/SKILL.md must exist');
  const values = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))].map(match => match[1]);

  const bundled = values(await read('packages/session/src/session-skills.ts'), /const bundledSkills = \[([^\]]*)\]/);
  assert.equal(bundled.length, 1, 'packages/session/src/session-skills.ts bundledSkills present');
  assert.deepEqual([...new Set(values(bundled[0], /'skills\/([^']+)'/g))].sort(), names, 'packages/session/src/session-skills.ts bundledSkills');

  const manifest = JSON.parse(await read('package.json'));
  const piSkills = manifest.pi.skills.map((entry: string) => entry.replace(/^\.\/skills\//, '')).sort();
  assert.deepEqual(piSkills, names, 'package.json pi.skills');

  const pkg = await read('apps/station/bundle/package.mjs');
  const artifactLine = pkg.match(/const artifactSkills = Object\.freeze\(\[([^\]]*)\]\);/);
  assert.ok(artifactLine, 'package.mjs artifactSkills present');
  assert.deepEqual(values(artifactLine[1], /'([^']+)'/g).sort(), names, 'apps/station/bundle/package.mjs artifactSkills');

  const layout = await read('packages/host/src/native-layout.ts');
  assert.deepEqual(values(layout, /'station\/skills\/([^/']+)\/SKILL\.md'/g).sort(), names, 'packages/host/src/native-layout.ts requiredFiles');

  const devBuild = await read('tools/dev-build.sh');
  const archiveLine = devBuild.split('\n').find(line => line.includes('git archive "$commit" workflows')) ?? '';
  assert.deepEqual(values(archiveLine, /skills\/([a-z0-9-]+)/g).sort(), names, 'tools/dev-build.sh host artifact skills');

  const pfSh = await read('tools/release/lib/steps/pf.sh');
  const unpack = pfSh.match(/^\s*run tar .*skills\/.*$/m)?.[0] ?? '';
  assert.deepEqual(values(unpack, /skills\/([a-z0-9-]+)/g).sort(), names, 'tools/release/lib/steps/pf.sh unpack line');
  assert.deepEqual(values(pfSh, /check "\$platform\/skills\/([a-z0-9-]+)\/SKILL\.md 就位"/g).sort(), names, 'tools/release/lib/steps/pf.sh presence checks');
  assert.deepEqual(values(pfSh, /tree\.skills\/([a-z0-9-]+)=/g).sort(), names, 'tools/release/lib/steps/pf.sh BUILD-INFO tree lines');

  const bundleCheck = await read('tools/release/lib/steps/bundle-check.sh');
  const loop = bundleCheck.match(/for skill in ([^;]+); do/);
  assert.ok(loop, 'bundle-check.sh skill loop present');
  assert.deepEqual(loop[1].trim().split(/\s+/).sort(), names, 'tools/release/lib/steps/bundle-check.sh skill loop');

  const common = await read('tools/release/lib/common.sh');
  const pfTitle = common.split('\n').find(line => line.includes("pf) echo '")) ?? '';
  assert.deepEqual([...new Set(values(pfTitle, /skills\/([a-z0-9-]+)/g))].sort(), names, 'tools/release/lib/common.sh release pf description');

  const fixtureLoops: [string, RegExp, string][] = [
    ['apps/station/bundle/native-package.test.mjs', /for \(const skill of \[([^\]]+)\]\)/, 'native-package fixture'],
    ['tools/release/test/native-envelope.test.mjs', /for \(const skill of \[([^\]]+)\]\)/, 'native-envelope fixture'],
    ['apps/station/bundle/package.test.mjs', /for \(const name of \[([^\]]+)\]\) \{\s*test\(`rejects a pf artifact/, 'package fixture'],
  ];
  for (const [rel, pattern, label] of fixtureLoops) {
    const match = (await read(rel)).match(pattern);
    assert.ok(match, `${label} skill list present in ${rel}`);
    assert.deepEqual(values(match[1], /'([^']+)'/g).sort(), names, `${label} (${rel})`);
  }
});
