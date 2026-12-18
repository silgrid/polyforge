// carries: packages/ui/src/workflow/chat.tsx, packages/ui/src/workflow/editor.tsx
import { expect, test } from '@playwright/test';
import { loadWorkflow } from './workflow-test-kit.ts';
async function seedChatDraft(page: import('@playwright/test').Page, name: string) {
  return page.evaluate((laneName: string) => {
    const wf = (window as any).__wf;
    return wf.seed({ name: laneName, summary: '原始说明', body: '# 正文', files: {
      'steps/build.md': '构建', 'steps/review.md': '审查',
    }, header: { format: 1, lane: laneName, summary: '原始说明', steps: [
      { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' },
      { id: 'review', run: 'session', brief: 'steps/review.md', budget: '20m', back: ['build'] },
    ] } });
  }, name);
}
test('chat answers only on explicit send, keeps history and leaves draft content alone on plain replies', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await seedChatDraft(page, 'chat-flow');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:test-model'] } }); }, draftId); await expect(page.locator('.wf-model-hint')).toContainText('当前主机模型：pi:test-model'); await expect(page.locator('.wf-thread')).toContainText('描述你想调整的内容'); await page.getByLabel('对话内容').fill('请帮我检查'); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存'); expect(await page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'chatDraft').length)).toBe(0);
  await page.evaluate(() => { (window as any).__wf.control.chatQueue = [
    { kind: 'plain', text: '先检查 build 的说明。' }, { kind: 'plain', text: '第二轮回答' },
  ]; });
  const before = await page.evaluate(id => (window as any).__wf.draft(id), draftId);
  await page.getByRole('button', { name: '发送' }).click(); await expect(page.locator('.wf-thread')).toContainText('请帮我检查'); await expect(page.locator('.wf-thread')).toContainText('先检查 build 的说明。'); await expect(page.getByLabel('对话内容')).toHaveValue(''); await page.getByLabel('对话内容').fill('继续'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.locator('.wf-thread')).toContainText('第二轮回答');
  const after = await page.evaluate(id => {
    const wf = (window as any).__wf;
    return { draft: wf.draft(id), calls: wf.calls.filter((call: any) => call.method === 'chatDraft'), names: wf.installed().names };
  }, draftId);
  expect(after.draft.conversation.map((message: any) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']); expect(after.draft.header).toEqual(before.header); expect(after.draft.body).toBe(before.body); expect(after.draft.files).toEqual(before.files); expect(after.calls.length).toBe(2); expect(after.calls[0].input.message).toBe('请帮我检查'); expect(after.calls[1].input.message).toBe('继续'); expect(after.names).toEqual(['develop', 'local']); await expect(page.getByText('已保存到本地')).toHaveCount(0);
});
test('chat can be cancelled, errors can be retried, server errors stay in the thread and manual editing still works', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await seedChatDraft(page, 'chat-errors');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:model-a'] } }); }, draftId); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '慢了', delayMs: 4000 }]; }); await page.getByLabel('对话内容').fill('慢问题'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByRole('button', { name: '取消' })).toBeVisible(); await expect(page.locator('.wf-msg.me')).toContainText('慢问题'); await page.getByRole('button', { name: '取消' }).click(); await expect.poll(() => page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'chatAborted').length)).toBe(1); await expect(page.locator('.wf-thread [role=alert]')).toContainText('已取消发送，可重试'); await expect(page.getByRole('button', { name: '发送' })).toBeEnabled(); await expect(page.getByLabel('对话内容')).toHaveValue('慢问题'); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'error', message: '主机模型不可用' }]; }); await page.getByRole('button', { name: '发送' }).click(); await expect(page.locator('.wf-thread [role=alert]')).toContainText('主机模型不可用'); await expect(page.locator('.wf-thread [role=alert]')).toContainText('仍可手动编辑'); await expect(page.getByLabel('对话内容')).toHaveValue('慢问题'); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '重试成功' }]; }); await page.getByRole('button', { name: '重试' }).click(); await expect(page.locator('.wf-thread')).toContainText('重试成功'); await expect(page.locator('.wf-thread [role=alert]')).toHaveCount(0); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'serverError', message: 'AI 输出无效' }]; }); await page.getByLabel('对话内容').fill('坏输出'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.locator('.wf-thread')).toContainText('AI 输出无效');
  const withError = await page.evaluate(id => (window as any).__wf.draft(id), draftId);
  expect(withError.conversation.at(-1).role).toBe('error'); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '修正后回答' }]; }); await page.getByRole('button', { name: '重试' }).click(); await expect(page.locator('.wf-thread')).toContainText('修正后回答'); await page.getByLabel('说明', { exact: true }).fill('手编仍可用'); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('手编仍可用');
});
test('proposal shows a diff, applies only after confirmation, and stale or invalid proposals are refused', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await seedChatDraft(page, 'prop-flow');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:model-a'] } }); }, draftId);
  await page.evaluate(() => {
    const wf = (window as any).__wf;
    const header = { format: 1, lane: 'prop-flow', summary: '建议摘要', params: { team: 'next' }, steps: [
      { id: 'build', run: 'session', brief: 'steps/build.md', budget: '45m' },
      { id: 'review', run: 'session', brief: 'steps/review.md', budget: '20m', back: ['build'] },
      { id: 'verify', run: 'session', brief: 'steps/verify.md', budget: '15m', back: ['review'] },
    ] };
    const files = { 'steps/build.md': '构建', 'steps/review.md': '审查二', 'steps/verify.md': '验证说明' };
    wf.control.chatQueue = [
      { kind: 'proposal', proposalId: 'p1', text: '建议增加 verify 并延长 build 时限。', name: 'prop-flow',
        summary: '建议摘要', header, body: '# 新正文', files },
      { kind: 'proposal', proposalId: 'p2', text: '过期建议', baseRevision: 1, name: 'prop-flow',
        summary: '过期摘要', header, body: '# 过期正文', files },
    ];
  });
  await page.getByLabel('对话内容').fill('增加验证步骤'); await page.getByRole('button', { name: '发送' }).click();
  const first = page.locator('.wf-proposal').first();
  await expect(first).toContainText('修改步骤 build：时限 30m → 45m'); await expect(first).toContainText('新增步骤 verify'); await expect(first).toContainText('新增说明 steps/verify.md'); await expect(first).toContainText('说明：原始说明 → 建议摘要'); await expect(first).toContainText('高级参数 params：未设置 → {"team":"next"}'); await expect(first).toContainText('正文 第 1 行：# 正文 → # 新正文'); await expect(first).toContainText('说明 steps/review.md 第 1 行：审查 → 审查二'); await expect(first).toContainText('说明 steps/verify.md 新增第 1 行：验证说明');
  const beforeApply = await page.evaluate(id => (window as any).__wf.draft(id), draftId);
  expect(beforeApply.header.steps).toHaveLength(2); expect(beforeApply.summary).toBe('原始说明'); expect(await page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'applyProposal').length)).toBe(0); await first.getByRole('button', { name: '应用到草稿' }).click(); await expect(page.getByText('已应用 AI 建议，尚未保存到本地。')).toBeVisible(); await expect(page.getByLabel('说明', { exact: true })).toHaveValue('建议摘要'); await expect(page.locator('.wf-chip')).toHaveCount(3); await expect(page.locator('.wf-chip').filter({ hasText: 'verify' })).toBeVisible();
  const applied = await page.evaluate(id => {
    const wf = (window as any).__wf;
    return { draft: wf.draft(id), apply: wf.calls.filter((call: any) => call.method === 'applyProposal').at(-1),
      saves: wf.calls.filter((call: any) => call.method === 'saveDraft').length, names: wf.installed().names };
  }, draftId);
  expect(applied.draft.header.steps).toHaveLength(3); expect(applied.draft.header.steps[0].budget).toBe('45m'); expect(applied.draft.body).toBe('# 新正文'); expect(applied.draft.files['steps/verify.md']).toBe('验证说明'); expect(applied.apply.input.proposalId).toBe('p1'); expect(applied.apply.input.ifRevision).toBe(beforeApply.revision); expect(applied.saves).toBe(0); expect(applied.names).toEqual(['develop', 'local']); await page.getByLabel('对话内容').fill('再改一版'); await page.getByRole('button', { name: '发送' }).click();
  const second = page.locator('.wf-proposal').last();
  await expect(second).toContainText('基于修订 1'); await second.getByRole('button', { name: '应用到草稿' }).click(); await expect(second.locator('[role=alert]')).toContainText('建议已过期，未覆盖当前草稿'); await expect(second.locator('[role=alert]')).toContainText('请重新发送请求生成新建议');
  const stillApplied = await page.evaluate(id => (window as any).__wf.draft(id), draftId);
  expect(stillApplied.summary).toBe('建议摘要'); expect(stillApplied.body).toBe('# 新正文'); await page.evaluate(() => { (window as any).__wf.control.applyFail = 1; }); await second.getByRole('button', { name: '应用到草稿' }).click(); await expect(second.locator('[role=alert]')).toContainText('无法应用建议'); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('建议摘要');
});
test('saving aborts a running chat and settles without leaving busy; unavailable models keep manual editing usable', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await seedChatDraft(page, 'chat-save');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: [] } }); }, draftId); await expect(page.locator('.wf-model-hint')).toContainText('主机未配置默认模型'); await expect(page.locator('.wf-model-hint')).toContainText('仍可手动编辑'); await page.getByLabel('说明', { exact: true }).fill('手编可用'); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存'); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '迟到的回复', delayMs: 4000 }]; }); await page.getByLabel('对话内容').fill('边聊边存'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByRole('button', { name: '取消' })).toBeVisible(); expect(await page.evaluate(id => (window as any).__wf.draft(id).input, draftId)).toBe('边聊边存'); await page.getByRole('button', { name: '保存到本地' }).click(); await expect(page.getByText('保存成功，草稿已删除。')).toBeVisible();
  const result = await page.evaluate(() => {
    const wf = (window as any).__wf;
    return {
      aborted: wf.calls.filter((call: any) => call.method === 'chatAborted').length,
      saves: wf.calls.filter((call: any) => call.method === 'saveDraft'),
      saved: wf.events.filter((event: any) => event.kind === 'saved').length,
    };
  });
  expect(result.aborted).toBe(1); expect(result.saves).toHaveLength(1); expect(result.saved).toBe(1); expect(await page.evaluate(() => (window as any).__wf.installed().names)).toContain('chat-save');
  const other = await seedChatDraft(page, 'model-error');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:x'], error: '读取失败' } }); }, other); await expect(page.locator('.wf-model-hint')).toContainText('模型配置读取失败（读取失败）'); await page.getByLabel('说明', { exact: true }).fill('继续手编'); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, other)).toBe('继续手编');
});

test('retrying a persisted user and error uses retryLast without duplicating the user turn', async ({ page }) => {
  await loadWorkflow(page); const draftId = await seedChatDraft(page, 'chat-retry');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:model-a'] } }); }, draftId);
  await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'serverError', message: 'AI 输出无效' }]; });
  await page.getByLabel('对话内容').fill('坏输出'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.locator('.wf-thread')).toContainText('AI 输出无效');
  await page.getByLabel('对话内容').fill('新的未发输入'); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '修正后回答' }]; }); await page.getByRole('button', { name: '重试' }).click();
  await expect(page.locator('.wf-thread')).toContainText('修正后回答'); const after = await page.evaluate(id => { const wf = (window as any).__wf; return { draft: wf.draft(id), calls: wf.calls.filter((c: any) => c.method === 'chatDraft') }; }, draftId);
  expect(after.draft.conversation.map((m: any) => m.role)).toEqual(['user', 'error', 'assistant']); expect(after.calls.length).toBe(2); expect(after.calls[1].input.retryLast).toBe(true); expect(after.calls[1].input.message).toBeUndefined(); await expect(page.getByLabel('对话内容')).toHaveValue('新的未发输入');
});
test('refresh participant counts in-flight chat as dirty, aborts it and blocks on failed draft save', async ({ page }) => {
  await loadWorkflow(page); const draftId = await seedChatDraft(page, 'chat-refresh');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:model-a'] } }); }, draftId); await expect.poll(() => page.evaluate(() => (window as any).__wf.refreshId())).toBe('工作流草稿');
  await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '迟到', delayMs: 4000 }]; }); await page.getByLabel('对话内容').fill('在途输入'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByRole('button', { name: '取消' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(true); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await page.evaluate(() => (window as any).__wf.calls.filter((c: any) => c.method === 'chatAborted').length)).toBe(1);
  expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(false); expect(await page.evaluate(id => (window as any).__wf.draft(id).input, draftId)).toBe('在途输入');
  await page.evaluate(() => { (window as any).__wf.control.failWrite = 1; }); await page.getByLabel('说明', { exact: true }).fill('刷新保存失败'); expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(true); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(false);
  await expect(page.getByLabel('说明', { exact: true })).toHaveValue('刷新保存失败'); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('原始说明'); await expect(page.locator('.wf-foot-status')).toContainText('服务暂时不可用');
  expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('刷新保存失败'); expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(false);
});

test('a delayed AI reply with local content edits and a remote write becomes an explicit conflict', async ({ page }) => {
  await loadWorkflow(page); const draftId = await seedChatDraft(page, 'chat-window');
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:model-a'] } }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · chat-window' })).toBeVisible(); await page.evaluate(() => { (window as any).__wf.control.chatQueue = [{ kind: 'plain', text: '延迟回复', delayMs: 500 }]; });
  await page.getByLabel('对话内容').fill('帮我改'); await page.getByRole('button', { name: '发送' }).click(); await expect(page.getByRole('button', { name: '取消' })).toBeVisible(); await page.getByLabel('说明', { exact: true }).fill('本地等待修改'); await page.evaluate(id => { (window as any).__wf.externalWrite(id, { summary: '远端说明', body: '远端正文' }); }, draftId);
  await expect(page.locator('.wf-foot-status')).toContainText('其他窗口更新'); await expect(page.getByRole('button', { name: '载入最新草稿' })).toBeVisible(); await expect(page.getByRole('button', { name: '用本地修改覆盖最新' })).toBeVisible(); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('远端说明'); await expect(page.getByLabel('说明', { exact: true })).toHaveValue('本地等待修改'); await expect(page.locator('.wf-thread')).toContainText('延迟回复');
  await page.getByRole('button', { name: '用本地修改覆盖最新' }).click(); await page.getByRole('dialog').getByRole('button', { name: '确认覆盖' }).click(); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存'); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('本地等待修改'); await expect(page.locator('.wf-thread')).toContainText('延迟回复');
});

test('content diff shows body changes beyond line twenty and new or removed step details', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf, old = Array.from({ length: 22 }, (_, i) => `旧行${i + 1}`).join('\n'); return wf.seed({ name: 'deep', summary: '说明', body: old, files: { 'steps/build.md': '构建', 'steps/review.md': '审查' }, header: { format: 1, lane: 'deep', summary: '说明', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }, { id: 'review', run: 'session', brief: 'steps/review.md' }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:m'] } }); const body = Array.from({ length: 22 }, (_, i) => `新行${i + 1}`).join('\n'); (window as any).__wf.control.chatQueue = [{ kind: 'proposal', proposalId: 'deep', text: '建议', name: 'deep', summary: '说明', header: { format: 1, lane: 'deep', summary: '说明', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }, { id: 'verify', run: 'tool:publish', budget: '15m', back: ['build'] }] }, body, files: { 'steps/build.md': '构建', 'steps/review.md': '审查' } }]; }, draftId);
  await page.getByLabel('对话内容').fill('改正文'); await page.getByRole('button', { name: '发送' }).click(); const card = page.locator('.wf-proposal').first();
  await expect(card).toContainText('正文 第 21 行：旧行21 → 新行21'); await expect(card).toContainText('新增步骤 verify：执行 工具 · 发布；时限 15m；返工 build'); await expect(card).toContainText('移除步骤 review：执行 会话；说明路径 steps/review.md');
});
