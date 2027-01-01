import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const lint = resolve('tools/wordlint/wordlint.mjs');

function repo(t, files, { words, exempt = '' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'wordlint-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const write = (p, text) => {
    mkdirSync(dirname(join(cwd, p)), { recursive: true });
    writeFileSync(join(cwd, p), text);
  };
  const run = (...args) => spawnSync(process.execPath, [lint, ...args], { cwd, encoding: 'utf8' });
  git('init', '-q');
  mkdirSync(join(cwd, '.polyforge'), { recursive: true });
  if (words === undefined) copyFileSync('.polyforge/ui-words.tsv', join(cwd, '.polyforge/ui-words.tsv'));
  else write('.polyforge/ui-words.tsv', words);
  write('.polyforge/ui-words-exempt.tsv', exempt);
  for (const [p, text] of Object.entries(files)) write(p, text);
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  return { run, write };
}

test('flags disallowed short labels with file, line, bad word and preferred word, and ignores full sentences', t => {
  const { run } = repo(t, {
    'packages/ui/src/kit/sample.tsx': [
      'export const state = "在跑";',
      'export const compound = (why: string) => `没做成 · ${why}`;',
      'export const prefix = () => <span>还没有项目</span>;',
      'export const filter = (name: string) => `只看${name}`;',
      'export const sentence = "这里有自己建的说明，不是完整标签。";',
      'export const ok = "运行中";',
      'export const period = () => <p>还没有环境变量。</p>;',
      'export const bareEmpty = "还没有";',
      'export const jsxDynamic = (name: string) => <span>只看{name}</span>;',
      'export const jsxBad = (n: number) => <span>子 agent {n}</span>;',
      'export const queuedState = "排队";',
    ].join('\n') + '\n',
    'apps/desktop/src/renderer/nav.tsx': 'export const title = <h1>票队列</h1>;\n',
    'packages/ui/src/kit/sample.test.ts': 'export const ignored = "在跑";\n',
    'apps/desktop/src/main/app.ts': 'export const outside = "在跑";\n',
  });
  const res = run();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:1\t在跑\t运行中/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:2\t没做成\t失败/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:3\t还没有…\t暂无…/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:7\t还没有…\t暂无…/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:8\t还没有\t暂无/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:10\t子 agent\t子代理/);
  assert.match(res.stderr, /packages\/ui\/src\/kit\/sample\.tsx:11\t排队\t排队中/);
  assert.match(res.stderr, /apps\/desktop\/src\/renderer\/nav\.tsx:1\t票队列\t工单队列/);
  assert.doesNotMatch(res.stderr, /sample\.tsx:4/);
  assert.doesNotMatch(res.stderr, /sample\.tsx:5/);
  assert.doesNotMatch(res.stderr, /sample\.tsx:6/);
  assert.doesNotMatch(res.stderr, /sample\.tsx:9/);
  assert.doesNotMatch(res.stderr, /sample\.test\.ts/);
  assert.doesNotMatch(res.stderr, /apps\/desktop\/src\/main/);
});

test('honors file and directory exemptions and requires a reason for every exemption', t => {
  const { run } = repo(t, {
    'packages/ui/src/kit/exempt.ts': 'export const keep = "在跑";\n',
    'packages/ui/src/workflow/view.tsx': 'export const later = "开跑";\n',
    'packages/ui/src/kit/clean.ts': 'export const label = "运行中";\n',
  }, {
    exempt: [
      'packages/ui/src/kit/exempt.ts\t历史原文',
      'packages/ui/src/workflow/\t第二批改完就删',
    ].join('\n') + '\n',
  });
  const pass = run();
  assert.equal(pass.status, 0, pass.stderr);
  const deferred = run('--include-deferred');
  assert.equal(deferred.status, 1);
  assert.match(deferred.stderr, /packages\/ui\/src\/workflow\/view\.tsx:1\t开跑\t执行/);
  assert.doesNotMatch(deferred.stderr, /exempt\.ts/);

  const badExempt = repo(t, { 'packages/ui/src/kit/a.ts': 'export const x = "运行中";\n' }, {
    exempt: 'packages/ui/src/kit/a.ts\n',
  });
  const badRes = badExempt.run();
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /reason/i);

  const scoped = repo(t, {
    'packages/ui/src/workitem/notes.tsx': 'export const ok = "待确认";\nexport const bad = "在跑";\n',
    'packages/ui/src/session/status.tsx': 'export const bad = "待确认";\n',
  }, {
    exempt: 'packages/ui/src/workitem/notes.tsx\t待确认\t运行记录类别\n',
  });
  const scopedRes = scoped.run();
  assert.equal(scopedRes.status, 1);
  assert.doesNotMatch(scopedRes.stderr, /notes\.tsx:1/);
  assert.match(scopedRes.stderr, /notes\.tsx:2\t在跑\t运行中/);
  assert.match(scopedRes.stderr, /status\.tsx:1\t待确认\t待答复/);
});

test('real config files are well-formed and every exempt path exists in the repository', () => {
  const words = readFileSync('.polyforge/ui-words.tsv', 'utf8')
    .split('\n').filter(line => line && !line.startsWith('#'));
  assert.ok(words.length >= 40);
  const seen = new Set();
  for (const line of words) {
    const parts = line.split('\t');
    assert.equal(parts.length, 2, `bad word row: ${line}`);
    assert.ok(parts[0].trim() && parts[1].trim(), `empty word row: ${line}`);
    assert.ok(!seen.has(parts[0]), `duplicate word: ${parts[0]}`);
    seen.add(parts[0]);
  }
  const exempt = readFileSync('.polyforge/ui-words-exempt.tsv', 'utf8')
    .split('\n').filter(line => line && !line.startsWith('#'));
  for (const line of exempt) {
    const parts = line.split('\t');
    assert.ok(parts.length === 2 || parts.length === 3, `bad exempt row: ${line}`);
    assert.ok(parts.every(part => part.trim().length > 0), `empty exempt row: ${line}`);
    if (parts.length === 3) assert.ok(seen.has(parts[1]), `exempt word missing from ui-words.tsv: ${parts[1]}`);
    const target = parts[0].endsWith('/') ? parts[0].slice(0, -1) : parts[0];
    assert.ok(existsSync(target), `exempt path missing: ${parts[0]}`);
  }
});
