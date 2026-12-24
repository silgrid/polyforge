// flaky-tickets.mjs FLAKY_TSV: a draft ticket for each flaky test of a gate run (its flaky.tsv, lib/rerun.sh), or a comment
// on the ticket of the same test while that one is open. Run by run.sh after the gate; exit 1 when one was not filed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PROJECT = 'polyforge';
const ENDED = ['done', 'canceled', 'failed'];
const pf = (...args) => JSON.parse(execFileSync('pf', ['--json', ...args], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'inherit'] }) || '{}');

const rows = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));
const open = new Map();
for (let after = ''; after !== undefined;) {
  const page = pf('queue', '--project', PROJECT, '--summary', '--limit', '200', ...(after ? ['--after', after] : []));
  for (const { slug, goal, status } of page.items ?? []) if (!ENDED.includes(status)) open.set(goal, slug);
  after = page.next_cursor || undefined;
}
for (const [item, name, commit, log] of rows) {
  const goal = [...`门禁偶发：${name}`].slice(0, 500).join('');
  const body = `门禁 ${item} 里红了一次，单独连跑 20 次全过。\n\n- 测试：${name}\n- 提交：${commit}\n- 日志：${log}\n`;
  const slug = open.get(goal);
  try {
    if (slug) pf('file', 'comment', slug, '--body', body);
    else open.set(goal, pf('file', 'create', '--project', PROJECT, '--goal', goal, '--content', body).slug);
    console.log(`${slug ? '偶发已补评论' : '偶发已记票'}：${open.get(goal)} ${goal}`);
  } catch (error) {
    console.error(`偶发没记上票：${goal}：${error.message.split('\n')[0]}`);
    process.exitCode = 1;
  }
}
