import { mkdir, writeFile } from 'node:fs/promises';
const STEP = 'verify';
const MAX_PARALLEL = 4;
const sameCheck = (a, b) => a.cwd === b.cwd && JSON.stringify(a.argv) === JSON.stringify(b.argv);

function flakyChecker(all, label) {
  const doneRounds = new Set(all.filter(r => r.synthetic && r.step === STEP).map(r => r.round));
  return check => {
    const past = all.filter(r => r.step === STEP && r.label === label && doneRounds.has(r.round) && sameCheck(r, check));
    return past.some((r, i) =>
      r.exit !== 0 && past[i + 1]?.exit === 0 && past[i + 1].round === r.round && past[i + 1].version === r.version);
  };
}

function splitSegments(commands) {
  const segments = [];
  for (const check of commands) {
    const last = segments.at(-1);
    if (check.heavy || check.exclusive) segments.push({ serial: true, checks: [check] });
    else if (last && !last.serial && last.phase === check.phase) last.checks.push(check);
    else segments.push({ serial: false, phase: check.phase, checks: [check] });
  }
  return segments;
}

async function runPlan(commands, runCheck) {
  const results = new Map();
  for (const segment of splitSegments(commands)) {
    if (segment.serial) {
      for (const check of segment.checks) results.set(check, await runCheck(check));
      continue;
    }
    const byLane = new Map();
    for (const [i, check] of segment.checks.entries()) {
      const key = check.group ? `group:${check.group}` : `item:${i}`;
      byLane.set(key, [...byLane.get(key) ?? [], check]);
    }
    const queue = [...byLane.values()];
    const worker = async () => {
      while (queue.length > 0) {
        const lane = queue.shift()!;
        for (const check of lane) results.set(check, await runCheck(check));
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, worker));
  }
  return results;
}

async function rerunFailed(commands, first, wasFlaky, runCheck, records) {
  const settle = async check => {
    const r1 = first.get(check);
    if (r1.exit === 0) return { ...check, state: '通过', ids: [r1.id], red: false };
    if (wasFlaky(check)) return { ...check, state: '红，本票已偶发过一次', ids: [r1.id], red: true };
    const r2 = await runCheck(check);
    const all = await records();
    const moved = all.find(r => r.id === r1.id)?.version !== all.find(r => r.id === r2.id)?.version;
    return { ...check, state: moved ? '提交已变，须回 sync' : r2.exit === 0 ? '偶发' : '红', ids: [r1.id, r2.id], red: moved || r2.exit !== 0 };
  };
  const rows = [];
  for (const check of commands) rows.push(await settle(check));
  return rows;
}

async function writeReport(rows, diagnostics, deferred) {
  const lines = [
    '| 仓 | 检查 | 结果 | 证据 |', '|---|---|---|---|',
    ...rows.map(r => `| ${r.repo} | ${r.name} | ${r.state} | ${r.ids.join('、')} |`), '',
    ...diagnostics.map(text => `- 诊断：${text}`),
    ...deferred.map(({ name, repo, missing }) => `- ${name}（${repo}）：本机不具备 ${missing.join('、')}，留给发布门禁`),
  ];
  await mkdir('artifacts/verify', { recursive: true });
  await writeFile('artifacts/verify/report.md', lines.join('\n') + '\n');
}

export default async ({ call, record, records, log }) => {
  const plan = await call('checks', { tier: 'light' });
  if (plan.unconfigured.length) throw new Error(`仓库没有检查配置：${plan.unconfigured.join('、')}`);
  const wasFlaky = flakyChecker(await records(), plan.label);
  const runCheck = async check => {
    const opts = { cwd: check.cwd, unit: check.name, heavy: check.heavy, exclusive: check.exclusive };
    const res = await record(check.label ?? plan.label, check.argv, opts);
    log(`${check.name} 退出码 ${res.exit}（证据 ${res.id}）`);
    if (res.exit === 126 || res.exit === 127) throw new Error(`${check.name} 跑不起来（退出码 ${res.exit}，证据 ${res.id}）`);
    return res;
  };
  const first = await runPlan(plan.commands, runCheck);
  const rows = await rerunFailed(plan.commands, first, wasFlaky, runCheck, records);
  await writeReport(rows, plan.diagnostics, plan.deferred);
  const red = rows.filter(r => r.red);
  const flaky = rows.filter(r => r.state === '偶发');
  if (!red.length) {
    const text = rows.length ? `${rows.length} 条都过了${flaky.length ? `（偶发 ${flaky.length} 条）` : ''}` : '当前计划里没有要跑的命令';
    return { status: 'done', text, fields: { red: 0, flaky: flaky.length } };
  }
  const failed = red.map(r => r.name).join(',');
  const fields = { red: red.length, flaky: flaky.length, failed, evidence: red.flatMap(r => r.ids).join(',') };
  return { status: 'fail', text: `没过：${red.map(r => `${r.name}（证据 ${r.ids.join('、')}）`).join('、')}`, fields };
};
