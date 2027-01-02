import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commands, GroupDiag, type Command } from '../../src/kernel/index.ts';
import { repoRoot, runPf } from '../helpers.ts';
import { deadSocketPath } from '../isolation.ts';

const verbs = join(repoRoot, 'skills', 'polyforge', 'verbs');
const page = (file: string) => readFileSync(join(verbs, file), 'utf8');

const topics: readonly [string, string][] = [
  ['agents', 'agents.md'],
  ['pages', 'pages.md'],
  ['visual', 'visual.md'],
  ['onboard', 'onboard.md'],
  ['workflow-format', 'workflow-format.md'],
  ['checks-format', 'checks-format.md'],
  ['agent-format', 'agent-format.md'],
];

const fullPages: readonly [string, string, string][] = [
  ['msg', 'message', 'message.md'],
  ['file', 'file', 'file.md'],
  ['submit', 'submit', 'submit.md'],
  ['watch', 'watch', 'watch.md'],
  ['answer', 'answer', 'answer.md'],
  ['workflow', 'workflow', 'workflow.md'],
  ['recall', 'recall', 'recall.md'],
  ['remember', 'remember', 'remember.md'],
  ['ops', 'ops', 'ops.md'],
  ['fleet', 'fleet', 'fleet.md'],
  ['feedback', 'feedback', 'feedback.md'],
  ['doctor', 'doctor', 'doctor.md'],
];

const expectedActions = ['agents', 'msg --full', 'pages', 'visual', 'file --full', 'submit --full', 'watch --full', 'answer --full',
  'workflow --full', 'recall --full', 'remember --full', 'ops --full', 'fleet --full', 'onboard', 'feedback --full', 'doctor --full', 'here'];

test('pf help lists what you can do, and every static topic or --full target prints its article', { timeout: 30_000 }, async () => {
  const top = await runPf(['help'], {});
  assert.equal(top.code, 0, top.stderr);
  assert.equal(top.stderr, '');
  assert.match(top.stdout, /^pf — polyforge client CLI\n\nWhat you can do:\n/);
  const section = top.stdout.slice(top.stdout.indexOf('What you can do:\n'), top.stdout.indexOf('\nData-plane verbs'));
  const rows = section.split('\n').slice(1).filter((line) => line !== '');
  assert.equal(rows.length, 15);
  const targets = rows.flatMap((line) => [...line.matchAll(/pf help ([a-z-]+(?: --full)?)/g)].map((m) => m[1]!));
  assert.deepEqual(targets.sort(), expectedActions.sort());

  for (const target of expectedActions) {
    if (target === 'here') continue;
    const [name, flag] = target.split(' ') as [string, string | undefined];
    const result = await runPf(['help', name, ...(flag ? ['--full'] : [])], {});
    assert.equal(result.code, 0, `${target}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    const file = topics.find(([topic]) => topic === name)?.[1] ?? fullPages.find(([command]) => command === name)![2];
    assert.equal(result.stdout, page(file), target);
  }

  assert.match(top.stdout, /Data-plane verbs \(via the daemon to the Cell's aihub\):\n {2}file {11}Create, edit, show or comment on a work item/);
  assert.match(top.stdout, /Global flags \(before the command; --json and --profile also after it\):\n {2}--json/);
  assert.match(top.stdout, /Topics \(pf help <topic>\):\n {2}extensions/);
});

test('pf help <command> keeps its usage and adds one --full line only where a help page exists', { timeout: 30_000 }, async () => {
  const msg = await runPf(['help', 'msg'], {});
  assert.equal(msg.code, 0, msg.stderr);
  assert.match(msg.stdout, /^usage: pf msg /);
  assert.match(msg.stdout, /\nFull usage: pf help msg --full\n$/);
  assert.ok(!msg.stdout.includes(page('message.md')));

  const pageOf = (name: string) => ({ msg: 'message', agent: 'agents' })[name] ?? name;
  for (const { name } of commands.filter((command) => existsSync(join(verbs, `${pageOf(command.name)}.md`)))) {
    const listed = await runPf(['help', name], {});
    assert.ok(listed.stdout.endsWith(`\nFull usage: pf help ${name} --full\n`), name);
  }

  const withoutPage = commands.filter(({ name }) => !existsSync(join(verbs, `${pageOf(name)}.md`)));
  assert.ok(withoutPage.length > 0);
  for (const { name } of withoutPage) {
    const bare = await runPf(['help', name], {});
    assert.equal(bare.code, 0, `${name}: ${bare.stderr}`);
    assert.doesNotMatch(bare.stdout, /Full usage: pf help /, name);
    const forced = await runPf(['help', name, '--full'], {});
    assert.deepEqual([forced.code, forced.stdout], [1, ''], name);
    assert.match(forced.stderr, /no full help page/, name);
  }
});

test('pf help resolves aliases and topics, and refuses unknown names and missing pages', { timeout: 30_000 }, async () => {
  const alias = await runPf(['help', 'workflows'], {});
  const canonical = await runPf(['help', 'workflow'], {});
  assert.deepEqual(alias, canonical);
  assert.match(alias.stdout, /\nFull usage: pf help workflow --full\n$/);
  const aliasFull = await runPf(['help', 'workflows', '--full'], {});
  assert.deepEqual([aliasFull.code, aliasFull.stderr, aliasFull.stdout], [0, '', page('workflow.md')]);

  for (const [topic, file] of topics) {
    const result = await runPf(['help', topic], {});
    assert.deepEqual([result.code, result.stderr, result.stdout], [0, '', page(file)], topic);
    const full = await runPf(['help', topic, '--full'], {});
    assert.deepEqual([full.code, full.stderr, full.stdout], [0, '', page(file)], topic);
  }

  assert.deepEqual(await runPf(['help', 'nosuch'], {}), { code: 2, stdout: 'pf: unknown command "nosuch"\n', stderr: '' });

  const ghost: Command = {
    name: 'ghost', group: GroupDiag, summary: 'a ghost verb', noConfigLoad: true,
    load: async () => ({ usage: 'pf ghost', setup() {}, async run() {} }),
  };
  const agentFull = await runPf(['help', 'agent', '--full'], {});
  assert.deepEqual([agentFull.code, agentFull.stderr, agentFull.stdout], [0, '', page('agents.md')]);

  const missing = await runPf(['help', 'ghost', '--full'], {}, { commands: [...commands, ghost] });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /ghost/);
  assert.match(missing.stderr, /no full help page/);
  const listed = await runPf(['help', 'ghost'], {}, { commands: [...commands, ghost] });
  assert.equal(listed.code, 0, listed.stderr);
  assert.doesNotMatch(listed.stdout, /Full usage: pf help /);
});

test('the format topics print their complete article offline and in a step or task', { timeout: 30_000 }, async () => {
  const dead = deadSocketPath();
  for (const topic of ['workflow-format', 'checks-format', 'agent-format']) {
    const base = await runPf(['help', topic], { PF_DAEMON_SOCKET: dead });
    assert.deepEqual([base.code, base.stderr, base.stdout], [0, '', page(`${topic}.md`)], topic);
    const step = await runPf(['help', topic], { PF_DAEMON_SOCKET: dead, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test' });
    assert.deepEqual(step, base, topic);
  }
});

test('static help works offline without a host or config, in a workflow step and in a task', { timeout: 30_000 }, async () => {
  const dead = deadSocketPath();
  for (const argv of [['help'], ['help', 'agents'], ['help', 'msg', '--full'], ['help', 'pages'], ['help', 'visual'], ['help', 'onboard'], ['help', 'feedback', '--full']]) {
    const base = await runPf(argv, { PF_DAEMON_SOCKET: dead });
    assert.equal(base.code, 0, argv.join(' '));
    assert.equal(base.stderr, '');
    const step = await runPf(argv, { PF_DAEMON_SOCKET: dead, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test' });
    assert.deepEqual(step, base, argv.join(' '));
    const task = await runPf(argv, { PF_DAEMON_SOCKET: dead, PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'm-test' });
    assert.deepEqual(task, base, argv.join(' '));
  }
});

test('pf help file lists all subcommands, shared create/edit flags, summary, and full usage pointer', { timeout: 30_000 }, async () => {
  const r = await runPf(['help', 'file'], {});
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^usage: pf file create --project P --goal G /);
  const subcommands = [
    'pf file edit <id> [flags] | --stdin',
    'pf file comment <id> --body TEXT [--reply-to COMMENT]',
    'pf file show <id> [--events]',
    'pf file jira <id>',
    'pf file dep add <blocking> <blocked> [--kind KIND]',
    'pf file dep rm <blocking> <blocked> [--kind KIND]',
    'pf file dep list <id>',
    'pf file review <id> --content TEXT | --skip WORDS',
    'pf file analysis confirm <id> [--approve]',
    'pf file note list [<id>] [--project P] [--milestone M] [--state S]',
    'pf file followup list --project P [--state unclaimed|claimed|dismissed|all] [--area A] [--source ID] [--limit N] [--after FU]',
    'pf file followup add <id> --title T [--body TEXT] [--area A] [--severity S] [--note NOTE] [--recurs FU]',
    'pf file followup claim <followup> --ticket <id>',
    'pf file followup dismiss <followup> --reason TEXT',
  ];
  for (const line of subcommands) assert.ok(r.stdout.includes(line), line);
  assert.ok(r.stdout.includes('Other flags of create and edit:\n'));
  const sharedFlags = [
    '  --goal TEXT',
    '  --content TEXT',
    '  --label LABEL',
    '  --priority P',
    '  --milestone NAME',
    '  --bundle NAME',
    '  --parent ID',
    '  --attr PATH=JSON',
    '  --waiting-on VALUE',
    '  --assignee USER',
  ];
  for (const flag of sharedFlags) assert.ok(r.stdout.includes(flag), flag);
  assert.ok(r.stdout.includes('\nCreate, edit, show or comment on a work item; manage its dependencies\n'));
  assert.ok(r.stdout.endsWith('\nFull usage: pf help file --full\n'));
});

test('pf help extensions maps all ten entry points to their extending.md subsections and footer, and pf help submit lists all six flags', { timeout: 30_000 }, async () => {
  const ext = await runPf(['help', 'extensions'], {});
  assert.equal(ext.code, 0, ext.stderr);
  assert.equal(ext.stderr, '');
  const lines = ext.stdout.trimEnd().split('\n');
  assert.equal(lines[0], 'Extension points — each documented in one docs/extending.md subsection:');
  const entries: readonly [string, string][] = [
    ['repos/<repo>/AGENTS.md (else CLAUDE.md)', 'Per-repo rules'],
    ['docs/agents/ area notes', 'Area notes'],
    ['projects/<hub>/<project>.json workflows.<lane>.step.<id> models, params, skip', 'Model candidates'],
    ['harnessFacts (packages/contract/src/candidate.ts)', 'Harness facts and lookup'],
    ['config.toml [host] default_models', 'Host default chain'],
    ['projects/<hub>/<project>.json memory_policy', 'Memory policy'],
    ['config.toml [workspace."<path>".project.<p>] hub', 'Workspace mapping'],
    ['config.toml [host]', 'Daemon knobs'],
    ['config.toml [host] claude_bin, packages/host/src/agy-install.ts', 'Harness installations and Step rules'],
    ['custom-workflows/<lane>/LANE.md, steps/<id>.md', 'Custom workflow bundles'],
  ];
  assert.equal(lines.length, entries.length + 3);
  for (const [i, [left, section]] of entries.entries()) {
    const escaped = left.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(lines[i + 1]!, new RegExp(`^ {2}${escaped} +docs/extending\\.md › ${section}$`), `${left} -> ${section}`);
  }
  assert.equal(lines[11], 'Daily-use guide: docs/user-guide.md');
  assert.equal(lines[12], 'Read them at https://github.com/silgrid/polyforge/tree/main/docs — a host carries no docs/');

  const sub = await runPf(['help', 'submit'], {});
  assert.equal(sub.code, 0, sub.stderr);
  assert.equal(sub.stderr, '');
  assert.match(sub.stdout, /^usage: pf submit <id> /);
  for (const flag of [
    '  -adopt-capsule string\n',
    '  -allow-no-acceptance ## Acceptance\n',
    '  -approve\n',
    '  -models string\n',
    '  -priority string\n    \tqueue priority (low|normal|high|urgent) (default "normal")\n',
    '  -session\n',
  ]) assert.ok(sub.stdout.includes(flag), flag);
  assert.ok(sub.stdout.endsWith('\nFull usage: pf help submit --full\n'));
});
