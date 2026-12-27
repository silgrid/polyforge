// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/session-tools.css
// The conversation the session look is checked with (session-look.spec.ts):
// a report with headings, a table, inline code paths, emoji bullets and a numbered list after a folded process of seven
// calls, then a short follow-up turn with a code block.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { permissionView } from './permission-views.ts';

const model = { id: 'glm-5.3', provider: 'fixture' };
const catalog = { models: [{ ...model, name: 'glm-5.3', efforts: ['low', 'medium', 'high'] }] };
const at = (second: number) => Date.UTC(2026, 11, 3, 6, 21, 0) + second * 1000;
const key = (n: number) => `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`;
const user = (text: string, second: number) => ({ role: 'user', content: text, timestamp: at(second) });
const reply = (text: string, second: number) => ({ role: 'assistant', content: text, timestamp: at(second), model: model.id, provider: model.provider });
const tool = (n: number, toolName: string, args: Record<string, unknown>, output = 'ok') =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, output, args });

const report = `## 结论

dev.27 发布前还剩 **3 个阻塞项**，其余都已合入 V。下面按负责的 lane 列出，路径都是相对 \`V/\` 的。

### 🚧 阻塞项

| # | 项目 | 负责 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | 冒烟改用本地频道 | REL | 进行中 | \`R/lib/steps/smoke-local.sh\` 仍拉线上 Bundle |
| 2 | e2e 文案改为「Bundle 版本」 | INTEG | 待开始 | \`desktop/test/workstation-e2e.mjs:753\` |
| 3 | 重新登录框补一句配对码提示 | R401 | 已完成 | 等待合入 |

### ✅ 已就绪

- 📦 **Bundle**：签名和信封都校验过，\`sha256\` 与 \`latest.json\` 一致
- 📱 **Android**：冷启动冒烟 26/26 通过，\`knob-audit\` 无未登记开关
- 🌐 **主页**：SITE4 已发布，\`vm-check\` 0 FAIL
- 🔐 **PWA**：配对与 Cookie 续期 28/28 通过；真 iPhone 待发布后测

### 下一步

1. 先修 \`smoke-local.sh\`，改为 \`DIST_CHANNEL=local\` 并从本地频道取 Bundle
2. 再跑一次 \`dev-release.sh full --until rehearse\`
3. 全绿后由你确认发布 🚀

> 注意：\`workstation-e2e.mjs\` 的文案改动还没在真主机上跑过，rehearse 时一起验证。`;

const fixed = `已改好，冒烟 **12/12 通过** 🎉。关键改动只有一处：

\`\`\`bash
# R/lib/steps/smoke-local.sh
-  channel_url="https://dl.polyforge.silgrid.ai/dev"
+  channel_url="file://$STAGE_DIR/channel"   # DIST_CHANNEL=local
\`\`\`

要我接着跑 \`dev-release.sh full --until rehearse\` 吗？大约需要 25 分钟。`;

const rows: [string, Record<string, unknown>][] = [
  ['u1', user('帮我看一下 dev.27 发布前还剩哪些阻塞项，顺便整理成表格。', 0)],
  ['t1', tool(1, 'read', { path: 'lanes/D26-dist/REL1/handoff.md' })],
  ['t2', tool(2, 'read', { path: 'lanes/D26-dist/INTEG-LIST.md' })],
  ['t3', tool(3, 'Bash', { command: 'rg -n "TODO|阻塞" R/lib/steps' })],
  ['t4', tool(4, 'read', { path: 'V/desktop/test/workstation-e2e.mjs' })],
  ['t5', tool(5, 'Bash', { command: 'R/test/run-tests.sh' })],
  ['t6', tool(6, 'grep', { pattern: 'DIST_CHANNEL', path: 'R/' })],
  ['t7', tool(7, 'read', { path: 'wave-plan.md' })],
  ['a1', reply(report, 16)],
  ['u2', user('好的，先修第 1 项，改完跑一遍冒烟。\n不要动 R/vm 下的文件。', 60)],
  ['t8', tool(8, 'edit', { path: 'R/lib/steps/smoke-local.sh' })],
  ['t9', tool(9, 'Bash', { command: 'R/test/run-tests.sh smoke-local' })],
  ['a2', reply(fixed, 101)],
];

const agent = (status: string, tools: { name: string; args: Record<string, unknown>; status: string }[], result?: string) =>
  ({ status, toolCount: tools.length, tools, result });
const nightly = [{ name: 'Read', args: { file_path: 'src/nightly.ts' }, status: 'success' }];

/** One more turn, a step of each outcome in its process: done, failed, an edit, a sub-agent done and one never heard of again. */
export const outcomes: [string, Record<string, unknown>][] = [
  ['u3', user('再跑一遍全部冒烟。', 120)],
  ['o1', tool(21, 'read', { path: 'R/lib/steps/smoke-local.sh' }, 'channel_url="file://$STAGE_DIR/channel"')],
  ['o2', { ...tool(22, 'Bash', { command: 'R/test/run-tests.sh' }, 'smoke-local 超时\n\n11 通过，1 失败'), isError: true }],
  ['o3', { ...tool(23, 'edit', { path: 'R/lib/wait.sh' }), diff: { patch: '--- R/lib/wait.sh\n+++ R/lib/wait.sh\n@@ -1 +1 @@\n-sleep 30\n+sleep 60', added: 1, removed: 1 } }],
  ['o4', { ...tool(24, 'Agent', { description: '核对夜间任务' }), agent: agent('completed', nightly, '夜间任务不受影响。') }],
  ['o5', { ...tool(25, 'Agent', { description: '核对别的步骤' }), agent: agent('running', nightly) }],
  ['a3', reply('等待时间改长后通过。', 160)],
];

/** The App fixture with seed-pi holding the conversation above, `more` rows after it, opened in its tab. */
export async function openLookSession(page: Page, request: APIRequestContext, more: typeof rows = []) {
  expect((await request.post('/__fixture/reset', { data: { usage: { usedTokens: 41_200, contextWindow: 200_000 } } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [...rows, ...more].map(([, row]) => row), entryIds: [...rows, ...more].map(([id]) => id), oldestEntryId: rows[0][0], hasMore: false } } }));
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: permissionView({ requested: 'guard', active: 'guard' }) }));
  await page.route('**/api/agent/*', route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.continue();
    return route.fulfill({ json: { requested: { model, effort: 'high' }, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(page.getByText('大约需要 25 分钟')).toBeVisible();
  await expect(page.locator('.session-process-toggle').first()).toContainText('7 次工具调用 · 耗时 16 秒');
}

export const scrollThread = (page: Page, where: 'top' | 'bottom') => page.locator('.session-thread').evaluate((el, end) => {
  el.scrollTop = end === 'top' ? 0 : el.scrollHeight;
}, where);
