#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = 'polyforge';
const wi = 'wi_fixture1';
const taskId = 'task_0123456789abcdef';
const asked = '2026-11-29T16:27:40Z';
const at = '2026-11-29T16:27:41Z';
const row = { id: wi, slug: `${project}#286`, project, goal: '验证工单与运行侧栏', status: 'running', bundle_name: 'quick-fix',
  created_at: '2026-11-29T16:00:00Z' };
const task = { id: taskId, spec: { project }, state: 'completed' };
const baseline = {
  queue: { items: [row], total: 1, next_cursor: '' },
  'file show': { ...row, content: '# 工单正文' },
  'task list': { tasks: [{ ...task, prompt_summary: '验证任务', report_tail: '任务结论' }] },
  'task show': { ...task, spec: { project, prompt: '验证任务\n原始提示' }, report: '# 任务报告\n任务结论' },
  'ops status': { queue: { running: 1, max_concurrent: 2 }, jobs: [{ work_item_id: wi, slug: row.slug, status: 'needs_input' }] },
  watch: { known: true, work_item: wi, slug: row.slug,
    execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'needs_input', started_at: asked } },
      pending_question: { id: 'q_fixture', step: 'build', question: '从这里继续吗？', asked_at: asked } }, events: [] },
  transcript: { work_item: wi, slug: row.slug,
    dispatches: [{ spawn: 1, step: 'build', round: 1, harness: 'pi', started_at: asked, running: true }],
    selection: { step: 'build', round: 1, spawns: [1] },
    entries: [{ seq: 1, spawn: 1, at, role: 'assistant', kind: 'text', text: '开始构建' }],
    total: 1, after: 0, next_after: 1, more: false },
  answer: { status: 'accepted', kind: 'reply', at, ask_at: asked, step: 'build', spawn_n: 1, delivered: true },
  override: { work_item: wi, posture: 'running', steps: [
    { id: 'build', status: 'in_progress', skippable: false, can_override_models: true, models: ['claude:claude-opus-5-5:high'], models_by: 'owner',
      effective: ['claude:claude-opus-5-5:high'], source: 'step override', model_effect_scope: 'next_dispatch' },
    { id: 'merge', skippable: true, can_override_models: true, effective: [], source: '' },
  ] },
  'override write': { work_item: wi, changed: true, posture: 'running', published: true,
    step: { id: 'merge', skippable: true, skip: true, skip_by: 'owner', can_override_models: true } },
  'file create': { ...row, id: 'wi_created1', slug: `${project}#287`, status: 'queued', goal: '新建的工单', updated_at: at },
};
const dir = dirname(fileURLToPath(import.meta.url));
const configPath = join(dir, 'work-items-replies.json');
const hasConfig = existsSync(configPath);
const overrides = hasConfig ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
const [flag, name, mode, ...argv] = process.argv.slice(2);
// Only the content flag's '-' reads stdin, the way pf does.
let stdin = '';
if (argv.includes('--content=-')) for await (const chunk of process.stdin) stdin += chunk;
const log = line => appendFileSync(join(dir, 'work-items-calls.jsonl'), JSON.stringify(line) + '\n');
if (hasConfig) {
  // test/work-items.test.ts keeps these in the station's environment, each carrying its secret.
  const checkedEnv = ['PF_STATION_PASSWORD', 'PF_API_KEY', 'PF_USER_ID', 'PF_PROFILE', 'ANTHROPIC_API_KEY'];
  const secret = 'synthetic-secret-never-forward';
  log({ prefix: [flag, name, mode], argv, cwd: process.cwd(), pid: process.pid,
    leakedEnv: Object.keys(process.env).filter(key => checkedEnv.includes(key) || process.env[key].includes(secret)),
    ...(stdin ? { stdin } : {}) });
}

const workId = /^wi_[A-Za-z0-9]{1,64}$/;
// pf file show takes a work item's wi_ ID or its slug.
const workRef = value => workId.test(value) || /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}#[0-9]{1,19}$/.test(value);
const taskPattern = /^task_[0-9a-f]{16}$/;
const exact = (...expected) => JSON.stringify(argv) === JSON.stringify(expected);
const [verb, arg, id] = argv;
// pf queue's flags after --project, in the order the station passes them: --summary, an optional --status, an optional
// --limit (1..200), an optional --after (a previous page's next_cursor).
const filters = argv.slice(3);
const flags = {};
let next = 0;
for (const name of ['summary', 'status', 'limit', 'after']) {
  if (filters[next] !== `--${name}`) continue;
  flags[name] = name === 'summary' ? true : filters[next + 1];
  next += name === 'summary' ? 1 : 2;
}
const { summary, status, after } = flags;
const limit = flags.limit === undefined ? undefined : Number(flags.limit);
const queueFilters = next === filters.length &&
  (!status || ['queued', 'running', 'paused', 'blocked', 'wrapped', 'failed', 'canceled'].includes(status)) &&
  (limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 200)) && (after === undefined || /^[A-Za-z0-9_-]+$/.test(after));
let key;
let target;
if (flag === '--profile' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && mode === '--json') {
  if (verb === 'queue' && arg === '--project' && id && queueFilters) [key, target] = ['queue', id];
  if (exact('ops', 'status') || exact('task', 'list')) key = `${verb} ${arg}`;
  if (exact('file', 'show', id) && workRef(id)) [key, target] = ['file show', id];
  if (exact('task', 'show', id) && taskPattern.test(id)) [key, target] = ['task show', id];
  if (exact('watch', arg, '--once') && workId.test(arg)) [key, target] = ['watch', arg];
  if (verb === 'watch' && workId.test(arg) && id === '--transcript') [key, target] = ['transcript', arg];
  if (argv.length === 3 && verb === 'answer' && workId.test(arg) && id.startsWith('--text=')) key = 'answer';
  if (exact('override', arg) && workId.test(arg)) key = 'override';
  if (argv.length === 4 && verb === 'override' && workId.test(arg) && id.startsWith('--step=')) key = 'override write';
  if (verb === 'file' && arg === 'create' && argv.slice(2).every(value => value.startsWith('--'))) key = 'file create';
}
if (!key) process.exit(2);
// The most specific reply wins: `<profile>/<key>/<target>`, `<profile>/<key>`, `<key>/<target>`, `<key>`.
const reply = overrides[`${name}/${key}/${target}`] ?? overrides[`${name}/${key}`] ?? overrides[`${key}/${target}`] ?? overrides[key]
  ?? { json: baseline[key] };
if (reply.delay) await new Promise(resolve => setTimeout(resolve, reply.delay));
if (reply.stderr) process.stderr.write(reply.stderr);
// The queue answers the way pf and the AIHub do (polyforge#286): only the asked status, in the order given (the AIHub's
// created_at DESC, id DESC), past --after's place, at most --limit items, the summary row without the body, and
// next_cursor naming the last row when more follow ('' at the end). `pageless`: an AIHub that predates paging.
const place = item => `wil1|${item.created_at}|${item.id}`;
const precedes = (a, b) => a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
function page(json) {
  const listed = json.items.filter(item => !status || item.status === status);
  const from = after === undefined ? undefined : Buffer.from(after, 'base64url').toString('utf8').split('|').slice(1);
  const rest = from ? listed.filter(item => precedes(from, [item.created_at, item.id])) : listed;
  const items = rest.slice(0, limit).map(item => {
    if (!summary) return item;
    const { content, attrs, labels, comments, ...kept } = item;
    return kept;
  });
  const next = rest.length > items.length ? Buffer.from(place(items.at(-1))).toString('base64url') : '';
  return { ...json, items, total: items.length, ...(reply.pageless ? {} : { next_cursor: next }) };
}
const answer = key === 'queue' && Array.isArray(reply.json?.items) ? page(reply.json) : reply.json;
if (Object.hasOwn(reply, 'json')) process.stdout.write(JSON.stringify(answer) + '\n');
if (reply.stdout) process.stdout.write(reply.stdout);
if (hasConfig) log({ end: process.pid });
process.exitCode = reply.exit ?? 0;
