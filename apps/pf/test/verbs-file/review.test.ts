// `pf file review`: the conclusion or the owner's words go to the host as given; what the host answers is said.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { noIndex, runPf, scratch, startStation, type Answer } from './helpers.ts';

const T = { timeout: 20_000 };
const route = 'POST /ticket/review';

async function fixture(t: { after(fn: () => Promise<void>): void }, answer: Answer) {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex, [route]: answer });
  t.after(async () => { await st.close(); sc.cleanup(); });
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  return { sc, env, review: (...argv: string[]) => runPf(['--user', 'usr_o', 'file', 'review', ...argv], env),
    sent: () => st.seen.filter((s) => s.method !== 'GET').map((s) => [`${s.method} ${s.path}`, JSON.parse(s.body)]) };
}
const reply = (over: object): Answer => ({ status: 200, body: JSON.stringify({ work_item_id: 'wi_abc', slug: 'pf-42', status: 'needs_owner', verdict: 'pass', ...over }) });

test('a conclusion from a file: passed, the default workflow bound, the owner next', T, async (t) => {
  const f = await fixture(t, reply({ bound_bundle: 'develop' }));
  const text = '审查方式：子代理\n结论：通过\n';
  writeFileSync(join(f.sc.dir, 'c.md'), text);
  const r = await f.review('pf-42', '--content', '@' + join(f.sc.dir, 'c.md'));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.sent(), [[route, { work_item_id: 'pf-42', content: text }]]);
  assert.equal(r.stdout, 'pf-42 已绑定项目的默认工作流 develop\npf-42 审查通过，等你确认；用户说可以跑之后：pf submit pf-42\n');
});

test("the owner's words for no review go with who said them", T, async (t) => {
  const f = await fixture(t, reply({ verdict: 'waived' }));
  const r = await f.review('pf-42', '--skip', '小改，不用审');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.sent(), [[route, { work_item_id: 'pf-42', skip: '小改，不用审', by: 'usr_o' }]]);
  assert.match(r.stdout, /^pf-42 免审查，等你确认；/);
});

test('a review that did not pass says the ticket is a draft', T, async (t) => {
  for (const [verdict, said] of [['revise', '改后通过'], ['reject', '退回']]) {
    const f = await fixture(t, reply({ status: 'draft', verdict }));
    const r = await f.review('pf-42', '--content', `结论：${said}`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `pf-42 审查没过（${said}），是草稿；改完再运行 pf file review pf-42\n`);
  }
});

test("the host's refusal is shown with every problem it named", T, async (t) => {
  const f = await fixture(t, { status: 409, body: JSON.stringify({ code: 'DAEMON-409', detail: 'pf-42 没有通过检查，票没有改动：\n- 缺三句说明\n- 缺「组件：」',
    extra: { reason: 'REVIEW_CHECKS', problems: ['缺三句说明', '缺「组件：」'] } }) });
  const r = await f.review('pf-42', '--content', '结论：通过');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /DAEMON-409: pf-42 没有通过检查，票没有改动：\n- 缺三句说明\n- 缺「组件：」/);
});

test('exactly one ticket and one of --content and --skip, else nothing is sent', T, async (t) => {
  const f = await fixture(t, reply({}));
  for (const argv of [['pf-42'], ['pf-42', '--content', 'a', '--skip', 'b'], ['--content', 'a']]) {
    const r = await f.review(...argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, /file review: /);
  }
  assert.deepEqual(f.sent(), []);
});
