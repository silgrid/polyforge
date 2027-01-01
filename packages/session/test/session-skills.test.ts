// carries: packages/session/src/session-skills.ts, packages/session/src/skills.ts, skills/lane-authoring/SKILL.md, skills/ticket-talk/SKILL.md, skills/polyforge-feedback/SKILL.md, skills/project-onboarding/SKILL.md, skills/agent-authoring/SKILL.md, skills/skill-authoring/SKILL.md, skills/automation-authoring/SKILL.md, skills/polyforge/verbs/workflow-format.md, skills/polyforge/verbs/checks-format.md, skills/polyforge/verbs/agent-format.md, skills/polyforge/verbs/agents.md, skills/polyforge/verbs/workflow.md, skills/polyforge/verbs/file.md, skills/polyforge/verbs/submit.md, docs/reference/config.md, skills/polyforge/SKILL.md
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findSkillConflicts, linkSessionSkills, skillProblems, skillTargets, unlinkCustomSkill } from '../src/session-skills.ts';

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

test('a Bundle switch moves the links to the new release, also when the old one was pruned', async t => {
  const { home, release, claude, pi, agy } = await setup(t);
  const first = await release('11111111-1111-4111-8111-111111111111');
  const second = await release('22222222-2222-4222-8222-222222222222');
  await linkSessionSkills({ skill: first, home });
  assert.deepEqual(await linkSessionSkills({ skill: second, home }), [claude, pi, agy].map(target => ({ target, outcome: 'linked' })));
  assert.equal(await readlink(claude), second);
  assert.equal(await readlink(pi), second);
  assert.equal(await readlink(agy), second);
  await rm(join(second, '..', '..', '..'), { recursive: true });
  const third = await release('33333333-3333-4333-8333-333333333333');
  assert.deepEqual((await linkSessionSkills({ skill: third, home })).map(link => link.outcome), ['linked', 'linked', 'linked']);
  assert.equal(await readlink(claude), third);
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

  const web = join(skill, '..', '..', '..', 'web');
  await mkdir(web);
  await rm(pi);
  await symlink(web, pi);
  assert.equal((await linkSessionSkills({ skill, home }))[1].outcome, 'kept');
});

test('a target the station cannot write is reported, and nothing happens without a bundled skill', async t => {
  const { root, home, release, claude, pi, agy } = await setup(t);
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'skills'), 'not a directory\n');
  const skill = await release('11111111-1111-4111-8111-111111111111');
  const links = await linkSessionSkills({ skill, home });
  assert.deepEqual(links.map(({ target, outcome }) => ({ target, outcome })),
    [{ target: claude, outcome: 'linked' }, { target: pi, outcome: 'failed' }, { target: agy, outcome: 'linked' }]);
  assert.match(links[1]!.why ?? '', /ENOTDIR/);
  assert.deepEqual(skillProblems(links, home), [{ skill: 'polyforge', place: '~/.pi/agent/skills', outcome: 'failed', why: links[1]!.why }]);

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

  const second = await release('22222222-2222-4222-8222-222222222222');
  const secondFormat = await outputFormat(second);
  assert.deepEqual(await linkSessionSkills({ skill: second, home }), all.map(target => ({ target, outcome: 'linked' })));
  assert.equal(await readlink(claudeFormat), secondFormat);
  assert.equal(await readlink(piFormat), secondFormat);
  assert.equal(await readlink(agyFormat), secondFormat);

  await rm(join(second, '..', '..', '..'), { recursive: true });
  const third = await release('33333333-3333-4333-8333-333333333333');
  assert.deepEqual(await linkSessionSkills({ skill: third, home }), [claude, pi, agy].map(target => ({ target, outcome: 'linked' })));
  for (const target of [claudeFormat, piFormat, agyFormat]) await assert.rejects(lstat(target), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), ['polyforge']);
  assert.deepEqual(await readdir(join(home, '.pi', 'agent', 'skills')), ['polyforge']);
  assert.deepEqual(await readdir(join(home, '.agents', 'skills')), ['polyforge']);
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

for (const name of ['lane-authoring', 'ticket-talk', 'polyforge-feedback', 'project-onboarding', 'agent-authoring', 'skill-authoring', 'automation-authoring']) test(`the ${name} skill is linked for Claude, Pi and Antigravity at their user-level skill directories`, async t => {
  const { home, release } = await setup(t);
  const skill = await release('talk');
  const dir = join(skill, '..', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), await readFile(new URL(`../../../skills/${name}/SKILL.md`, import.meta.url)));
  await linkSessionSkills({ skill, home });
  for (const base of ['.claude/skills', '.pi/agent/skills', '.agents/skills']) {
    const target = join(home, base, name);
    assert.equal(await readlink(target), dir);
    assert.match(await readFile(join(target, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
  }
  const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.pi.skills.includes(`./skills/${name}`));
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
  const format = await read('skills/polyforge/verbs/checks-format.md');
  const keys = new Set([...format.matchAll(/`([a-z_0-9]+)=/g)].map(match => match[1]));
  for (const key of ['fast_gate', 'scoped_command', 'full_command', 'host_requires', 'stack']) assert.ok(keys.has(key), key);
  assert.deepEqual([...keys].filter(key => !declared.has(key)), [], 'every key is in docs/reference/config.md');
  assert.ok(format.includes('`目录/*`'), 'how a directory is written');
});

test('the agent authoring skill leaves saving to the user and says how to try the agent before that', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../skills/${rel}`, import.meta.url)), 'utf8');
  const skill = await read('agent-authoring/SKILL.md');
  const description = /^description: (.+)$/m.exec(skill)![1];
  assert.ok(description.length <= 1024);
  for (const words of ['帮我建个智能体', 'create an agent', '不触发']) assert.ok(description.includes(words), words);
  assert.match(await read('polyforge/SKILL.md'), /帮我建个智能体.*`skills\/agent-authoring\/SKILL\.md`/);
  const showing = /^## 5\. .*\n([\s\S]*?)^## /m.exec(skill)![1];
  assert.match(showing, /保存只由用户在页面上点/);
  assert.match(showing, /保存以后怎么试/);
  const agents = await read('polyforge/verbs/agents.md');
  assert.match(agents, /Only a session this one\s+started can be stopped\./);
  assert.match(agents, /^pf agent stop <address\|name>$/m);
});

test('the skill authoring skill guides ordinary sessions to the skills page and leaves saving to the user', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../skills/${rel}`, import.meta.url)), 'utf8');
  const skill = await read('skill-authoring/SKILL.md');
  const description = /^description: (.+)$/m.exec(skill)![1];
  assert.ok(description.length <= 1024);
  for (const words of ['帮我建个技能', 'create a skill', '不触发']) assert.ok(description.includes(words), words);
  assert.match(await read('polyforge/SKILL.md'), /帮我建个技能.*`skills\/skill-authoring\/SKILL\.md`/);
  assert.match(skill, /新建技能/);
  assert.match(skill, /pf help/);
  assert.match(skill, /不要把帮助.*抄进正文/);
  assert.match(skill, /保存只由用户在页面上点/);
  assert.doesNotMatch(skill, /pf skill draft/);
});

test('the automation authoring skill covers dedup id, topics, schedules, data/, credentials, trial, and both examples', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../skills/${rel}`, import.meta.url)), 'utf8');
  const skill = await read('automation-authoring/SKILL.md');
  const description = /^description: (.+)$/m.exec(skill)![1];
  assert.ok(description.length <= 1024);
  for (const words of ['帮我写个自动化', 'create an automation', '不触发']) assert.ok(description.includes(words), words);
  assert.match(await read('polyforge/SKILL.md'), /帮我写个自动化.*`skills\/automation-authoring\/SKILL\.md`/);
  for (const expected of [
    /必须问用户/,
    /去重/,
    /专门/,
    /repeat/,
    /once/,
    /continuous/,
    /"days": \[1, 3, 5\]/,
    /不能以连字符开头、结尾或连续出现/,
    /连续起不来 6 次就停用并提醒/,
    /先.*监听.*再启用/,
    /保存已启用的任务时/,
    /--limit/,
    /SIGTERM/,
    /data\//,
    /各工具自己的登录/,
    /不要自己运行/,
    /试跑/,
    /保存只由用户在页面上点/,
    /pf help event/,
    /pf event send/,
  ]) {
    assert.match(skill, expected);
  }
  assert.doesNotMatch(skill, /pf automation draft/);
  assert.equal((skill.match(/```json/g) ?? []).length >= 2, true);
  assert.equal((skill.match(/```ts/g) ?? []).length >= 2, true);
});

test('skills and help route scheduled runs to an agent timer set on the page', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../skills/${rel}`, import.meta.url)), 'utf8');
  const authoring = await read('agent-authoring/SKILL.md');
  const lane = await read('lane-authoring/SKILL.md');
  const routing = await read('polyforge/SKILL.md');
  const workflow = await read('polyforge/verbs/workflow.md');
  const format = await read('polyforge/verbs/agent-format.md');
  const agents = await read('polyforge/verbs/agents.md');

  for (const [name, text] of [['agent-authoring', authoring], ['lane-authoring', lane], ['workflow', workflow]] as const) {
    assert.ok(text.includes('定时启动'), `${name} names 定时启动`);
  }
  assert.match(authoring, /到点自己开始/);
  assert.match(authoring, /没有设定时器的命令/);
  assert.match(lane, /没有设定时器的命令/);
  assert.match(lane, /`pf help workflow` 的「At a set time」/);
  assert.match(routing, /每天早上跑一遍.*`verbs\/workflow\.md`/);
  assert.match(workflow, /^### At a set time$/m);
  assert.match(workflow, /session started by an agent's timer/);
  assert.match(workflow, /no CLI command/);
  assert.match(workflow, /pf workflow start <工作流> --text/);
  assert.match(format, /定时器不写在这里/);
  assert.match(agents, /agent's scheduled timer.*in-session timers/s);
});

const movedSections = [
  {
    skill: 'lane-authoring',
    help: 'pf help workflow-format',
    article: 'workflow-format.md',
    moved: [
      '**车道名不能和内置车道相同**',
      '## 头只写工具要读的事实',
      '`format` 是数字，不是字符串',
      '`## 目标`、`## 正常路径`、`## 步骤`、`## 何时问人`、`## 硬底线`、`## 返工与停票`',
      '### 步骤会话：留下可核对的证据',
      '`pf step handoff --status done --body @handoff.md`',
      'pf agent start --agent <智能体> --text "<任务>"',
      '### 启动智能体：核对后决定',
      '`pf run decide <票> --next review --expect build@1',
      '## develop 示例：一张票从实现到收尾',
      '```markdown LANE.md',
      '## 自己写脚本',
      '```ts weekly/scripts/collect.ts',
      '- **收到**：`params`',
      '## 试跑：假走四条路，看东西对不对得上',
      '| 名字 | 什么情况 | 最低要求 |',
      '| 写法 | 意思 |',
      '**试跑没有查**：说明文字、同步冲突',
      '## 启动智能体：谁来跑它（`AGENT.md`）',
      '```markdown AGENT.md',
      'pf workflow validate <custom_dir>/my-develop\npf workflow trial <custom_dir>/my-develop',
      '## 副本、报错与恢复',
      '编辑副本位于 `<custom_dir>/_drafts/<wf_id>/`',
    ],
  },
  {
    skill: 'project-onboarding',
    help: 'pf help checks-format',
    article: 'checks-format.md',
    moved: [
      '## .polyforge/verify-scope.conf',
      '| 键 | 什么时候跑 |',
      '一行 `stack=<主要的那种>`',
      'stack=none\nhost_requires=pnpm|command -v pnpm|npm install -g pnpm@10',
      '容易错的地方：',
      '## diagnostics',
      '`no analyzer`：写了 `stack=none` 时是正常的',
      '## .polyforge/release-dev.md',
      '写清五件事：在哪台机器能做',
      '# 发开发版',
    ],
  },
  {
    skill: 'agent-authoring',
    help: 'pf help agent-format',
    article: 'agent-format.md',
    moved: [
      '一份草稿是一个目录，里面两个文件',
      '`prompt.md`：提示词全文，1 到 20000 字',
      '`name` 一行，最多 60 字；`note` 一行，最多 120 字',
      '内置的不能改名字',
      '联络员只能改提示词、一句说明和模型',
      '`base.json` 是主机记的',
      'pf agent draft <目录>',
      '`harness` 是 `claude`、`pi`、`codex` 或 `antigravity`',
      '"handover": { "auto": false, "messages": 3000, "megabytes": 0 }',
      '每句最多 2000 字',
    ],
  },
  {
    skill: 'ticket-talk',
    help: 'pf help file --full',
    article: 'file.md',
    moved: [
      '(proof: <command>, run in <dir>; expect: <result>) — carried by <step id>',
      'A ticket filed without `--bundle` is a registration ticket',
      '以前就停在「等你确认」的票，绑了车道的，用户说可以跑就直接提交',
      '工作流是 `session` 的不补分析、不审、不改绑',
    ],
  },
  {
    skill: 'ticket-talk',
    help: 'pf help submit --full',
    article: 'submit.md',
    moved: [
      '`[人工核对: <步骤>]`',
      '`组件：0 个`',
      '结论：通过｜改后通过｜退回\n审查方式：智能体｜子代理｜会话自查\n- <问题>；<文件和行>；<怎么改>\n',
      '里面不能有一级、二级标题',
      '「改后通过」「退回」留在草稿',
      "pf file review <id> --skip '<the owner's words>'",
      '`pf file analysis confirm <id> [--approve]`',
    ],
  },
];

test('what moved out of a skill is only in the help article the skill points to', async () => {
  const skills = fileURLToPath(new URL('../../../skills/', import.meta.url));
  for (const { skill, help, article, moved } of movedSections) {
    const kept = await readFile(join(skills, skill, 'SKILL.md'), 'utf8');
    const target = await readFile(join(skills, 'polyforge', 'verbs', article), 'utf8');
    assert.ok(kept.includes(help), `${skill} points to ${help}`);
    for (const text of moved) {
      assert.ok(target.includes(text), `${article} has: ${text}`);
      assert.ok(!kept.includes(text), `${skill} still has: ${text}`);
    }
  }
});

test('no skill or help article cites a section of a skill by number', async () => {
  const skills = fileURLToPath(new URL('../../../skills/', import.meta.url));
  const skillName = /ticket-talk|lane-authoring|project-onboarding|agent-authoring|skill-authoring|automation-authoring|output-format|polyforge-feedback/;
  const sectionNumber = /第\s*[\d一二三四五六七八九十]+\s*[节步]|\b(?:step|section)\s+\d/i;
  for (const file of await readdir(skills, { recursive: true })) {
    if (!file.endsWith('.md')) continue;
    const lines = (await readFile(join(skills, file), 'utf8')).split('\n');
    const cited = lines.filter(line => skillName.test(line) && sectionNumber.test(line));
    assert.deepEqual(cited, [], file);
  }
});

test('output-format diagram guidance names visual blocks, theme variables, narrow layout, fixed chart height, and two examples', async () => {
  const skill = await readFile(fileURLToPath(new URL('../../../skills/output-format/SKILL.md', import.meta.url)), 'utf8');
  const start = skill.indexOf('## 图形输出');
  assert.ok(start >= 0, 'output-format must have ## 图形输出 section');
  const end = skill.indexOf('\n## ', start + 4);
  const section = skill.slice(start, end >= 0 ? end : undefined);
  for (const expected of [
    '```visual',
    '```svg',
    'data with a trend or comparison',
    '--chart-0',
    '--chart-4',
    '--text',
    '--surface',
    '360',
    'fixed pixel height',
    'outer background, border or side padding',
  ]) {
    assert.ok(section.includes(expected), `diagram section missing ${expected}`);
  }
  assert.ok((section.match(/```visual/g) ?? []).length >= 2, 'diagram section must include flow and bar chart visual examples');
});

test('every skill under skills/ is listed in the runtime, skills page, packaging, build, release and test-fixture lists', async () => {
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

  const listed = values(await read('packages/session/src/skills.ts'), /^  \{ id: '([^']+)'/gm);
  assert.deepEqual(listed.sort(), names, 'packages/session/src/skills.ts catalog');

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

  const kitSkills = values(await read('tools/release/lib/common.sh'), /^SKILLS=\(([^)]*)\)/m);
  assert.deepEqual(kitSkills[0]?.split(' ').sort(), names, 'tools/release/lib/common.sh SKILLS');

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

test('custom skills report existing entries and dangling links, never replace a dangling link, and unlink only their own', async t => {
  const { root, home, release } = await setup(t);
  const skill = await release('11111111-1111-4111-8111-111111111111');
  const state = join(root, 'state');
  const ownSource = join(state, 'skills', 'mine');
  await mkdir(ownSource, { recursive: true });
  await writeFile(join(ownSource, 'SKILL.md'), '---\nname: mine\ndescription: "test"\n---\n\nbody\n');

  const [claude, pi, agy] = skillTargets(home, 'mine');
  await mkdir(join(pi, '..'), { recursive: true });
  await symlink(join(root, 'missing-target'), pi);
  await mkdir(claude, { recursive: true });
  assert.deepEqual(await findSkillConflicts(home, 'mine'), ['~/.claude/skills/mine', '~/.pi/agent/skills/mine']);

  const links = await linkSessionSkills({ skill, home, state, custom: ['mine'] });
  const mine = links.filter(link => link.target.endsWith('/mine'));
  assert.deepEqual(mine, [{ target: claude, outcome: 'kept' }, { target: pi, outcome: 'kept' }, { target: agy, outcome: 'linked' }]);
  assert.equal(await readlink(pi), join(root, 'missing-target'));
  assert.equal(await readlink(agy), ownSource);

  await unlinkCustomSkill(home, state, 'mine');
  assert.equal(existsSync(claude), true);
  assert.equal(await readlink(pi), join(root, 'missing-target'));
  await assert.rejects(lstat(agy), { code: 'ENOENT' });
});

test('all four authoring skills check pf help here first, and step checklists name pf help here', async () => {
  const read = (rel: string) => readFile(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
  for (const rel of [
    'skills/agent-authoring/SKILL.md',
    'skills/skill-authoring/SKILL.md',
    'skills/lane-authoring/SKILL.md',
    'skills/automation-authoring/SKILL.md',
  ]) {
    const text = await read(rel);
    const first = /^## .*\n([\s\S]*?)^## /m.exec(text)?.[1] ?? '';
    assert.match(first, /`pf help here`/, rel);
    assert.match(first, /有现成的就用，没有才新建/, rel);
    assert.match(first, /写完告诉用户用到了哪些已有的东西/, rel);
  }
  for (const rel of ['workflows/_shared/step-header.md', 'workflows/_shared/run-step.md']) {
    const text = await read(rel);
    assert.match(text, /`pf help here`/, rel);
  }
});
