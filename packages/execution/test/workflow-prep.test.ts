// workflow-prep.test.ts — the preparation's mechanical reading: the report's items, checkable acceptance and the
// lane/waiver checks.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptanceProblems, analysisWaived, checkableCriterion, confDeclared, deadPredecessors, planReviewOf, laneFitProblems } from '../src/index.ts';
import { appendDecided, parkedPredecessors, parsePrepReport, recommendationsAsDecided } from '../../contract/index.ts';

const T = { timeout: 10_000 };

/** A report in the fixed format; parts override its items. */
function report(parts: { est?: string; comp?: string; ac?: string; decided?: string; asks?: string; plan?: string; drop?: number; paths?: string; lane?: string } = {}): string {
  const items: [number, string][] = [
    [1, `### 1. 改动范围\n\n- src/a.ts\n\n${parts.est ?? '估算：app 新增 1 个文件、修改 2 个文件、单元 2 个'}\n${parts.comp ?? '组件：1 个（core）'}\n${parts.paths ?? '涉及路径：app:src/a.ts, app:src/b.ts'}`],
    [2, `### 2. 验收\n\n${parts.ac ?? '- AC1 运行 (proof: `go test ./x`, run in repo; expect: PASS)'}`],
    [3, '### 3. 断言旧行为的已有测试与文档\n\n无'],
    [4, '### 4. 与其他未完成票的依赖或冲突\n\n无'],
    [5, '### 5. 相关记忆\n\n无'],
    [6, '### 6. 风险\n\n无'],
    [7, `### 7. 已定（原型验证）\n\n${parts.decided ?? '无'}`],
    [8, `### 8. 问人清单\n\n${parts.asks ?? '无'}`],
    [9, `### 9. 建议车道\n\n${parts.lane ?? '建议车道：develop\n\n改的是代码'}`],
  ];
  const body = items.filter(([n]) => n !== parts.drop).map(([, s]) => s).join('\n\n');
  const plan = parts.plan === undefined ? '' : `\n\n### 方案\n\n${parts.plan}`;
  return `## 背景\n\nx\n\n## 验收\n\n- AC1 the thing works\n\n## 分析\n\n<!-- pf:auto-analysis task_0123456789abcdef unconfirmed -->\n\n${body}\n\n### 何时必须交回\n\n无${plan}\n`;
}

test('a clean report parses: items, size, no asks, no problems', T, () => {
  const r = parsePrepReport(report());
  assert.deepEqual(r.items, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(r.paths, [{ repo: 'app', path: 'src/a.ts' }, { repo: 'app', path: 'src/b.ts' }]);
  assert.equal(r.lane, 'develop');
  assert.equal(r.laneReason, '改的是代码');
  assert.equal(r.files, 3);
  assert.equal(r.components, 1);
  assert.deepEqual(r.asks, []);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(acceptanceProblems(report(), r), []);
});

test('asks: each names one listed trigger; an unlisted or missing trigger is a problem, never an ask', T, () => {
  const r = parsePrepReport(report({ asks: '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B\n- [随便] 什么\n- 没有标注' }));
  assert.deepEqual(r.asks, [{ trigger: '改变产品行为', text: '默认开还是关？选项：A 开／B 关；推荐：B' }]);
  assert.equal(r.problems.length, 2, r.problems.join('|'));
  assert.ok(r.problems.some((p) => p.includes('「随便」')));
  assert.ok(r.problems.some((p) => p.includes('没有标注触发')));
});

test('a report missing a required item, the estimate or the component line cannot be acted on', T, () => {
  assert.ok(parsePrepReport(report({ drop: 8 })).problems.includes('缺第 8 项'));
  assert.ok(parsePrepReport(report({ est: '大概 3 个文件' })).problems.includes('第 1 项缺估算行'));
  assert.ok(parsePrepReport(report({ comp: '' })).problems.some((p) => p.includes('组件')));
  assert.ok(parsePrepReport('## 背景\n\nx\n').problems.length > 0);
  // a heading inside a code block is not an item
  const fenced = report({ decided: '```\n### 8. 问人清单\n```' }).replace(/### 8\. 问人清单\n\n无/, '');
  assert.ok(parsePrepReport(fenced).problems.includes('缺第 8 项'));
});

test('checkable acceptance: a command and an observable result, or marked for a person', T, () => {
  assert.equal(checkableCriterion('AC1 x (proof: `make t`, run in repo; expect: exit 0)'), true);
  assert.equal(checkableCriterion('AC1 x（证明：`make t`；期望：输出 ok）'), true);
  assert.equal(checkableCriterion('AC1 x (proof: `make t`, run in repo)'), false, 'no observable result');
  assert.equal(checkableCriterion('AC1 x expect: ok'), false, 'no command');
  assert.equal(checkableCriterion('AC1 页面好看 [人工核对: 打开页面看]'), true);
});

test('acceptanceProblems: the ticket criterion or its item 2 line must be checkable; none at all is one problem', T, () => {
  const r = parsePrepReport(report({ ac: '- AC1 只说了动作' }));
  const p = acceptanceProblems(report({ ac: '- AC1 只说了动作' }), r);
  assert.equal(p.length, 1);
  assert.ok(p[0]!.startsWith('AC1 '));
  const self = '## 验收\n\n- AC1 x (proof: `t`, run in r; expect: ok)\n';
  assert.deepEqual(acceptanceProblems(self, parsePrepReport(self)), []);
  assert.deepEqual(acceptanceProblems('## 背景\n\nx\n', parsePrepReport('')), ['票里没有验收条件']);
});

test('appendDecided creates the section before the analysis, then appends to it', T, () => {
  const c = report();
  const one = appendDecided(c, '- 用 B');
  assert.ok(one.indexOf('## 已定') < one.indexOf('## 分析'));
  const two = appendDecided(one, '- 再加一条');
  assert.equal(two.split('## 已定').length, 2);
  assert.ok(two.indexOf('- 用 B') < two.indexOf('- 再加一条') && two.indexOf('- 再加一条') < two.indexOf('## 分析'));
  assert.equal(appendDecided(c, '  '), c);
  const r = parsePrepReport(report({ asks: '- [凭据或权限] 用哪把钥匙？推荐：只读那把' }));
  assert.equal(recommendationsAsDecided(r, '2026-12-07', 'owner'), '- 按建议（2026-12-07，owner）：用哪把钥匙？推荐：只读那把');
});

test('dead and parked predecessors: edge blockers only, a child never', T, () => {
  const waiting = [
    { slug: 'p#9', status: 'failed' },
    { slug: 'p#8', status: 'canceled', via: 'child' },
    { slug: 'p#7', status: 'parked' },
    { slug: 'p#6', status: 'running' },
    { slug: 'p#5', status: 'canceled' },
  ];
  assert.deepEqual(deadPredecessors(waiting).map((w) => w.slug), ['p#9', 'p#5']);
  assert.deepEqual(parkedPredecessors(waiting).map((w) => w.slug), ['p#7']);
  assert.deepEqual(parkedPredecessors([{ slug: 'p#4', status: 'parked', via: 'child' }]), []);
});

test('analysisWaived: a dated 免分析 line opening the analysis section, nothing else', T, () => {
  assert.equal(analysisWaived('## 分析\n\n免分析（2026-12-07，owner）\n'), true);
  assert.equal(analysisWaived('## 分析\n\n### 1. 改动范围\n\n免分析（x）\n'), false);
  assert.equal(analysisWaived('## 背景\n\n免分析（x）\n'), false);
});

test('item 1 must name the expected paths, item 9 the suggested lane; a malformed path is a problem', T, () => {
  assert.ok(parsePrepReport(report({ paths: '' })).problems.includes('第 1 项缺「涉及路径：」一行'));
  assert.ok(parsePrepReport(report({ lane: '用 develop 吧' })).problems.includes('第 9 项缺「建议车道：<车道名>」一行'));
  assert.ok(parsePrepReport(report({ drop: 9 })).problems.includes('缺第 9 项'));
  assert.ok(parsePrepReport(report({ paths: '涉及路径：src/a.ts' })).problems.some((p) => p.includes('不是 <仓库>:<路径>')));
  assert.deepEqual(parsePrepReport(report({ paths: '涉及路径：`docs:a.md`、web:src/x.ts' })).paths, [{ repo: 'docs', path: 'a.md' }, { repo: 'web', path: 'src/x.ts' }]);
});

test('laneFitProblems: the conf key\'s declared paths, the lane\'s globs, the file bound; an unreadable repository is not judged', T, () => {
  const r = { paths: [{ repo: 'app', path: 'docs/guide.md' }, { repo: 'app', path: 'src/a.ts' }], files: 2 };
  const conf = (repo: string, key: string): string[] | null => (repo === 'app' && key === 'docs_path' ? ['docs/', 'README.md'] : null);
  assert.deepEqual(laneFitProblems(null, r, conf), [], 'a lane that declares no fits fits everything');
  const docs = laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, r, conf);
  assert.equal(docs.length, 1);
  assert.ok(docs[0]!.startsWith('app:src/a.ts 不在仓库 app 用 docs_path 声明的路径里'), docs[0]);
  assert.deepEqual(laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, { paths: [{ repo: 'app', path: 'README.md' }], files: 1 }, conf), []);
  assert.deepEqual(laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, { paths: [{ repo: 'other', path: 'x.go' }], files: 1 }, conf), [], 'a repository not here is not judged');
  assert.deepEqual(laneFitProblems({ confPaths: '', paths: ['docs/**', '*.md'], maxFiles: 0 }, { paths: [{ repo: 'app', path: 'docs/a/b.md' }, { repo: 'app', path: 'x.md' }], files: 2 }, conf), []);
  assert.equal(laneFitProblems({ confPaths: '', paths: ['docs/**'], maxFiles: 0 }, r, conf).length, 1);
  assert.equal(laneFitProblems({ confPaths: '', paths: null, maxFiles: 1 }, r, conf)[0], '改动 2 个文件，超过车道的上限 1');
  assert.deepEqual(confDeclared('# c\ndocs_path=docs/\ndocs_check=x\n docs_path = README.md \n', 'docs_path'), ['docs/', 'README.md']);
});
