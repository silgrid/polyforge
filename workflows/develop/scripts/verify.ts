import { mkdir, writeFile } from 'node:fs/promises';

const same = (a, b) => a.cwd === b.cwd && JSON.stringify(a.argv) === JSON.stringify(b.argv);
export default async ({ call, record, records, log }) => {
  const { label, commands, deferred, diagnostics, unconfigured } = await call('checks', { tier: 'light' });
  if (unconfigured.length) throw new Error(`仓库没有检查配置：${unconfigured.join('、')}`);
  const all = await records();
  const doneRounds = new Set(all.filter(r => r.synthetic).map(r => `${r.step}@${r.round}`));
  const wasFlaky = c => all.filter(r => r.label === label && doneRounds.has(`${r.step}@${r.round}`) && same(r, c))
    .some((r, i, list) => r.exit !== 0 && list[i + 1]?.exit === 0 && list[i + 1].round === r.round && list[i + 1].version === r.version);
  const runCheck = async c => {
    const res = await record(c.label ?? label, c.argv, { cwd: c.cwd, unit: c.name, heavy: c.heavy, exclusive: c.exclusive });
    log(`${c.name} 退出码 ${res.exit}（证据 ${res.id}）`);
    if (res.exit === 126 || res.exit === 127) throw new Error(`${c.name} 跑不起来（退出码 ${res.exit}，证据 ${res.id}）`);
    return res;
  };
  const first = new Map();
  const lanes = new Map();
  for (const [i, c] of commands.entries()) if (!c.heavy && !c.exclusive) {
    const key = c.group ? `g:${c.group}` : `i:${i}`;
    lanes.set(key, [...lanes.get(key) ?? [], c]);
  }
  const queue = [...lanes.values()];
  const work = async () => { while (queue.length) for (const c of queue.shift()!) first.set(c, await runCheck(c)); };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, work));
  for (const c of commands.filter(c => c.heavy || c.exclusive)) first.set(c, await runCheck(c));
  const rows = [];
  for (const c of commands) {
    const r1 = first.get(c);
    const r2 = r1.exit === 0 || wasFlaky(c) ? undefined : await runCheck(c);
    const ids = r2 ? [r1.id, r2.id] : [r1.id];
    const red = r1.exit !== 0 && r2?.exit !== 0;
    const state = r1.exit === 0 ? '通过' : r2?.exit === 0 ? '偶发' : r2 ? '红' : '红，本票已偶发过一次';
    rows.push({ ...c, state, ids, red });
  }
  const red = rows.filter(r => r.red);
  const flaky = rows.filter(r => r.state === '偶发');
  const lines = ['| 仓 | 检查 | 结果 | 证据 |', '|---|---|---|---|',
    ...rows.map(r => `| ${r.repo} | ${r.name} | ${r.state} | ${r.ids.join('、')} |`), '',
    ...diagnostics.map(text => `- 诊断：${text}`),
    ...deferred.map(({ name, repo, missing }) => `- ${name}（${repo}）：本机不具备 ${missing.join('、')}，留给发布门禁`)];
  await mkdir('artifacts/verify', { recursive: true });
  await writeFile('artifacts/verify/report.md', lines.join('\n') + '\n');
  const summary = rows.length ? `${rows.length} 条都过了${flaky.length ? `（偶发 ${flaky.length} 条）` : ''}` : '当前计划里没有要跑的命令';
  if (!red.length) return { status: 'done', text: summary, fields: { red: 0, flaky: flaky.length } };
  const failed = red.map(r => r.name).join(',');
  const fields = { red: red.length, flaky: flaky.length, failed, evidence: red.flatMap(r => r.ids).join(',') };
  return { status: 'fail', text: `没过：${red.map(r => `${r.name}（证据 ${r.ids.join('、')}）`).join('、')}`, fields };
};
