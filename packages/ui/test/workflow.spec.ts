// carries: packages/ui/src/workflow/*
import { expect, test } from '@playwright/test';
import { loadWorkflow } from './workflow-test-kit.ts';

test('new dialog asks only name and summary and opens an empty draft', async ({ page }) => {
  await loadWorkflow(page); await page.evaluate(() => { (window as any).__wf.mount({ mode: 'create', afterOpen: 'editor' }); });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('工作流名称')).toBeVisible(); await expect(dialog.getByLabel('说明', { exact: true })).toBeVisible(); await expect(dialog.getByLabel('步骤名')).toHaveCount(0); await dialog.getByLabel('工作流名称').fill('Bad_Name'); await dialog.getByRole('button', { name: '创建' }).click(); await expect(dialog.getByRole('alert')).toContainText('名称需以小写字母开头'); await dialog.getByLabel('工作流名称').fill('develop'); await dialog.getByRole('button', { name: '创建' }).click(); await expect(dialog.getByRole('alert')).toContainText('同名工作流或草稿已存在'); await dialog.getByLabel('工作流名称').fill('docs-review'); await dialog.getByLabel('说明', { exact: true }).fill('检查文档'); await dialog.getByRole('button', { name: '创建' }).click(); await expect(page.getByRole('heading', { name: '新建工作流 · docs-review' })).toBeVisible(); await expect(page.getByText('还没有步骤。可以手动添加，也可以请 AI 起草。')).toBeVisible(); await expect(page.getByLabel('时限')).toHaveCount(0);
  const state = await page.evaluate(() => { const wf = (window as any).__wf; const opened = wf.events.find((event: any) => event.kind === 'opened'); return wf.draft(opened?.draft.id); });
  expect(state.header.steps).toEqual([]); expect(state.summary).toBe('检查文档'); expect(state.input).toBe('');
});

test('clone dialog names the source, keeps the copy in a draft and prefills input without sending', async ({ page }) => {
  await loadWorkflow(page); await page.evaluate(() => { (window as any).__wf.mount({ mode: 'clone', source: 'local', afterOpen: 'editor', initialInput: '分析建议：补充证据' }); });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/来源：local/)).toBeVisible(); await expect(dialog.getByLabel('工作流名称')).toHaveValue('local-copy'); await dialog.getByLabel('工作流名称').fill('develop'); await dialog.getByRole('button', { name: '创建' }).click(); await expect(dialog.getByRole('alert')).toContainText('同名工作流或草稿已存在'); await dialog.getByLabel('工作流名称').fill('local-copy'); await dialog.getByRole('button', { name: '创建' }).click(); await expect(page.getByRole('heading', { name: '克隆工作流 · local → local-copy' })).toBeVisible(); await expect(page.getByLabel('对话内容')).toHaveValue('分析建议：补充证据');
  const state = await page.evaluate(() => {
    const wf = (window as any).__wf, opened = wf.events.find((event: any) => event.kind === 'opened');
    return { draft: wf.draft(opened.draft.id), names: wf.installed().names,
      chatCalls: wf.calls.filter((call: any) => call.method === 'chatDraft').length,
      lastWrite: wf.calls.filter((call: any) => call.method === 'writeDraft').at(-1)?.update };
  });
  expect(state.draft.name).toBe('local-copy'); expect(state.draft.header.lane).toBe('local-copy'); expect(state.draft.files['steps/build.md']).toBe('build it'); expect(state.draft.input).toBe('分析建议：补充证据'); expect(state.names).toEqual(['develop', 'local']); expect(state.chatCalls).toBe(0); expect(state.lastWrite.input).toBe('分析建议：补充证据'); await page.evaluate(() => { (window as any).__wf.mount({ mode: 'clone', source: 'develop' }); }); await expect(page.getByRole('dialog').getByText(/来源：develop（内置）/)).toBeVisible(); await expect(page.getByLabel('工作流名称')).toHaveValue('develop-copy'); await page.getByRole('button', { name: '取消' }).click(); await expect.poll(() => page.evaluate(() => (window as any).__wf.events.some((event: any) => event.kind === 'closed'))).toBe(true);
});

test('editor restores the draft, autosaves, flushes on refresh and back, and resolves conflicts and failures', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await page.evaluate(() => {
    const wf = (window as any).__wf;
    return wf.seed({ name: 'docs', summary: '初始说明', body: '# 正文', files: { 'steps/build.md': '构建', 'steps/verify.md': '验证' },
      header: { format: 1, lane: 'docs', summary: '初始说明', steps: [
        { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' }, { id: 'verify', run: 'session', brief: 'steps/verify.md', back: ['build'] }] },
      conversation: [{ id: 'm1', role: 'user', text: '请帮我检查', at: 't' }, { id: 'm2', role: 'assistant', text: '好的，先看步骤。', at: 't' }], input: '未发内容' });
  });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:host-model'] } }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · docs' })).toBeVisible(); await expect(page.getByLabel('对话内容')).toHaveValue('未发内容'); await expect(page.getByText('请帮我检查')).toBeVisible(); await expect(page.getByText('好的，先看步骤。')).toBeVisible(); await expect(page.locator('.wf-chip')).toHaveCount(2);
  const writesBefore = await page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'writeDraft').length);
  await page.getByLabel('说明', { exact: true }).fill(''); await page.getByLabel('说明', { exact: true }).pressSequentially('新说明'); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存');
  const merged = await page.evaluate((id: string) => { const wf = (window as any).__wf; return { draft: wf.draft(id), count: wf.calls.filter((call: any) => call.method === 'writeDraft').length }; }, draftId);
  expect(merged.draft.summary).toBe('新说明'); expect(merged.count - writesBefore).toBe(1); await page.getByLabel('对话内容').fill('更新的输入'); expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(true); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await page.evaluate(id => (window as any).__wf.draft(id).input, draftId)).toBe('更新的输入'); expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(false); await page.evaluate(() => { (window as any).__wf.control.failWrite = 1; }); await page.getByLabel('说明', { exact: true }).fill('失败重试'); await expect(page.locator('.wf-foot-status')).toContainText('服务暂时不可用'); await expect(page.getByLabel('说明', { exact: true })).toHaveValue('失败重试'); await page.getByRole('button', { name: '重试保存' }).click(); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存'); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('失败重试'); await page.getByLabel('说明', { exact: true }).fill('返回前'); await page.getByRole('button', { name: '返回', exact: true }).click(); await expect.poll(() => page.evaluate(() => (window as any).__wf.events.some((event: any) => event.kind === 'back'))).toBe(true); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('返回前'); await page.getByLabel('说明', { exact: true }).fill('卸载前'); await page.evaluate(() => (window as any).__wf.unmount()); await expect.poll(() => page.evaluate(id => (window as any).__wf.draft(id)?.summary, draftId)).toBe('卸载前');
});

test('save blocks empty steps and keeps drafts on failure; discard needs confirmation and leaves installed workflows alone', async ({ page }) => {
  await loadWorkflow(page);
  const draftId = await page.evaluate(() => (window as any).__wf.seed({ name: 'build-flow', summary: '流程说明',
    header: { format: 1, lane: 'build-flow', summary: '流程说明', steps: [] } }));
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await page.getByRole('button', { name: '保存到本地' }).click(); await expect(page.locator('.wf-foot-status [role=alert]')).toContainText('至少需要一个步骤'); await expect.poll(() => page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'saveDraft').length)).toBe(0); await page.getByRole('button', { name: '添加步骤' }).click(); await page.getByLabel('步骤名').fill('build'); await page.getByLabel('说明路径').fill('steps/build.md'); await page.getByLabel('说明 steps/build.md').fill('执行构建'); await page.getByLabel('说明', { exact: true }).fill('新流程'); await page.evaluate(() => { (window as any).__wf.control.failSave = 1; }); await page.getByRole('button', { name: '保存到本地' }).click(); await expect(page.locator('.wf-foot-status [role=alert]')).toContainText('保存失败'); expect(await page.evaluate(id => !!(window as any).__wf.draft(id), draftId)).toBe(true); await page.getByRole('button', { name: '保存到本地' }).click(); await expect(page.getByText('保存成功，草稿已删除。')).toBeVisible(); await expect.poll(() => page.evaluate(id => (window as any).__wf.draft(id) === undefined, draftId)).toBe(true); expect(await page.evaluate(() => (window as any).__wf.events.find((event: any) => event.kind === 'saved')?.entry.name)).toBe('build-flow'); expect(await page.evaluate(() => (window as any).__wf.installed().names)).toContain('build-flow');
  const throwaway = await page.evaluate(() => (window as any).__wf.seed({ name: 'throwaway', summary: '放弃用',
    header: { format: 1, lane: 'throwaway', summary: '放弃用', steps: [{ id: 'a', run: 'tool:merge' }] } }));
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, throwaway); await page.getByRole('button', { name: '放弃草稿' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/已安装的工作流不受影响/)).toBeVisible(); await dialog.getByRole('button', { name: '取消' }).click(); expect(await page.evaluate(id => !!(window as any).__wf.draft(id), throwaway)).toBe(true); await page.evaluate(() => { (window as any).__wf.control.failDelete = 1; }); await page.getByRole('button', { name: '放弃草稿' }).click(); await dialog.getByRole('button', { name: '确认放弃' }).click(); await expect(page.locator('.wf-foot-status [role=alert]')).toContainText('删除失败'); expect(await page.evaluate(id => !!(window as any).__wf.draft(id), throwaway)).toBe(true); await page.getByRole('button', { name: '放弃草稿' }).click(); await dialog.getByRole('button', { name: '确认放弃' }).click(); await expect.poll(() => page.evaluate(id => (window as any).__wf.draft(id) === undefined, throwaway)).toBe(true); expect(await page.evaluate(() => (window as any).__wf.events.filter((event: any) => event.kind === 'discarded').length)).toBe(1); expect(await page.evaluate(() => (window as any).__wf.installed().names)).not.toContain('throwaway');
});

test('manual step edits fix back references, preserve advanced fields and validate inline', async ({ page }) => {
  await loadWorkflow(page); await page.setViewportSize({ width: 720, height: 800 });
  const draftId = await page.evaluate(() => {
    const wf = (window as any).__wf;
    const steps = [
      { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m', owes: ['handoff:完成'], access: { files: 'rw', network: 'none', deny: ['rm'] }, hub: { verbs: ['work'] }, custom_step: 'kept' },
      { id: 'review', run: 'session', brief: 'steps/review.md', budget: '20m', back: ['build'] },
      { id: 'verify', run: 'session', brief: 'steps/verify.md', budget: '10m', back: ['review'] },
      { id: 'sync', run: 'tool:sync', brief: '_shared/sync.md' }, { id: 'merge', run: 'tool:merge', back: ['sync'] },
      { id: 'wrap', run: 'session', brief: 'steps/wrap.md', budget: '15m' }, { id: 'extra', run: 'session', brief: 'steps/extra.md', budget: '15m' },
    ];
    const header = { format: 1, lane: 'rich', summary: '原始摘要', max_rework: 2, acceptance: 'required', exclusive: true, branch: 'epic/{seq}',
      fits: { conf_paths: 'docs/*' }, params: { team: 'core' }, custom_field: 'keep', steps };
    return wf.seed({ name: 'rich', summary: '原始摘要', header, body: '# 正文', files: {
      'steps/build.md': '构建说明', 'steps/review.md': '审查说明', 'steps/verify.md': '验证说明', '_shared/sync.md': '解决冲突', 'steps/wrap.md': '收尾', 'steps/extra.md': '额外' } });
  });
  const models = { host: ['pi:host-model'], project: ['claude:project-model'], steps: { build: ['pi:build-model:high'] } };
  await page.evaluate(({ id, models }) => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models }); }, { id: draftId, models }); await expect(page.getByRole('heading', { name: '编辑工作流 · rich' })).toBeVisible();
  const graphScroll = await page.evaluate(() => { const box = document.querySelector('.wf-graph-scroll') as HTMLElement;
    return { scrollable: box.scrollWidth > box.clientWidth, fits: document.documentElement.scrollWidth <= window.innerWidth }; });
  expect(graphScroll.scrollable).toBe(true); expect(graphScroll.fits).toBe(true); await page.getByRole('button', { name: '步骤 build' }).focus(); await page.keyboard.press('ArrowRight'); await expect(page.getByRole('button', { name: '2. review' })).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByLabel('步骤名')).toHaveValue('review'); await page.keyboard.press('ArrowDown'); await expect(page.getByLabel('步骤名')).toHaveValue('verify'); await page.keyboard.press('ArrowUp'); await expect(page.getByLabel('步骤名')).toHaveValue('review'); await expect(page.locator('.wf-model')).toContainText('claude:project-model（项目默认）'); await page.getByRole('button', { name: '1. build' }).click(); await expect(page.locator('.wf-model')).toContainText('pi:build-model:high（步骤设置）'); await page.getByRole('button', { name: '5. merge' }).click(); await expect(page.locator('.wf-model')).toContainText('工具步骤不调用模型'); await page.getByRole('button', { name: '2. review' }).click(); await page.getByLabel('步骤名').fill('inspect'); await expect(page.getByText('已修正返工引用：review → inspect')).toBeVisible(); await page.getByRole('button', { name: '3. verify' }).click(); await expect(page.getByLabel('返工到')).toHaveValue('inspect'); await page.getByRole('button', { name: '2. inspect' }).click(); await page.getByRole('button', { name: '移除此步骤' }).click(); await expect(page.getByText('已移除指向 inspect 的返工引用')).toBeVisible(); await page.getByRole('button', { name: '2. verify' }).click(); await expect(page.getByLabel('返工到')).toHaveValue(''); await page.getByRole('button', { name: '1. build' }).click(); await page.getByRole('button', { name: '下移' }).click(); await expect(page.getByRole('button', { name: '2. build' })).toHaveAttribute('aria-pressed', 'true'); await page.getByRole('button', { name: '上移' }).click(); await expect(page.getByRole('button', { name: '1. build' })).toHaveAttribute('aria-pressed', 'true'); await page.getByLabel('时限').fill('bad'); await expect(page.getByRole('alert').filter({ hasText: '时限示例' })).toBeVisible(); await page.getByLabel('时限').fill('45m'); await expect(page.getByRole('alert').filter({ hasText: '时限示例' })).toHaveCount(0); await page.getByLabel('执行方式').selectOption('tool:publish'); await expect(page.getByLabel('说明路径')).toHaveValue(''); await page.getByLabel('执行方式').selectOption('session'); await page.getByLabel('说明路径').fill('../escape.md'); await expect(page.getByRole('alert').filter({ hasText: '说明路径需为安全的相对路径' })).toBeVisible(); await page.getByLabel('说明路径').fill('_shared/new.md'); await page.getByLabel('说明 _shared/new.md').fill('共享新增'); await page.getByLabel('正文 Markdown').fill('# 新正文'); await page.getByText('预览正文').click(); await expect(page.locator('.wf-doc-preview')).toContainText('新正文'); await page.getByText('完整 YAML 头（参数、权限与交接要求）').click();
  const yamlBox = page.getByLabel('完整 YAML 头'), yaml = await yamlBox.inputValue();
  expect(yaml).toContain('owes'); expect(yaml).toContain('custom_field'); expect(yaml).toContain('acceptance'); await yamlBox.fill(yaml.replace(/summary: .*/, 'summary: YAML 摘要')); await page.getByRole('button', { name: '应用 YAML' }).click(); await expect(page.getByLabel('说明', { exact: true })).toHaveValue('YAML 摘要'); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true);
  const finalDraft = await page.evaluate(id => (window as any).__wf.draft(id), draftId);
  expect(finalDraft.header).toMatchObject({ max_rework: 2, acceptance: 'required', exclusive: true, branch: 'epic/{seq}',
    fits: { conf_paths: 'docs/*' }, params: { team: 'core' }, custom_field: 'keep' });
  expect(finalDraft.files['_shared/sync.md']).toBe('解决冲突'); expect(finalDraft.files['_shared/new.md']).toBe('共享新增');
  expect(finalDraft.header.steps.find((step: any) => step.id === 'build')).toMatchObject({ budget: '45m', run: 'session', brief: '_shared/new.md',
    owes: ['handoff:完成'], access: { files: 'rw', network: 'none', deny: ['rm'] }, hub: { verbs: ['work'] }, custom_step: 'kept' });
  expect(finalDraft.header.steps.find((step: any) => step.id === 'verify').back).toBeUndefined(); await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id, models: { host: ['pi:host-model'] } }); }, draftId); await expect(page.locator('.wf-model')).toContainText('pi:host-model（主机默认）');
  const invalidId = await page.evaluate(() => (window as any).__wf.seed({ name: 'broken', summary: '坏返工', body: '',
    header: { format: 1, lane: 'broken', summary: '坏返工', steps: [{ id: 'verify', run: 'session', brief: 'steps/verify.md', back: ['ghost'] }] },
    files: { 'steps/verify.md': '验证' } }));
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, invalidId); await expect(page.getByRole('alert').filter({ hasText: '返工目标 ghost 不存在' })).toBeVisible(); await page.getByRole('button', { name: '保存到本地' }).click(); await expect(page.locator('.wf-foot-status [role=alert]')).toContainText('verify：返工目标 ghost 不存在'); expect(await page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'saveDraft').length)).toBe(0);
});

test('temporary name collision keeps autosaving body edits and recovers after rename', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf; return wf.seed({ name: 'names', summary: '原名', body: '原正文', files: { 'steps/build.md': '构建' }, header: { format: 1, lane: 'names', summary: '原名', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await page.evaluate(() => { (window as any).__wf.control.takenNames = ['taken']; });
  await page.getByLabel('工作流名称').fill('taken'); await expect(page.getByRole('alert').filter({ hasText: '草稿名称 taken 已存在' }).first()).toBeVisible();
  await page.getByLabel('正文 Markdown').fill('冲突期间正文'); await expect(page.getByRole('alert').filter({ hasText: '草稿名称 taken 已存在' }).first()).toBeVisible(); await expect.poll(() => page.evaluate(id => (window as any).__wf.draft(id).body, draftId)).toBe('冲突期间正文'); expect(await page.evaluate(id => (window as any).__wf.draft(id).name, draftId)).toBe('names'); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(false); await expect(page.getByLabel('正文 Markdown')).toHaveValue('冲突期间正文');
  await page.getByLabel('工作流名称').fill('names-free'); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存');
  const saved = await page.evaluate(id => (window as any).__wf.draft(id), draftId); expect(saved.name).toBe('names-free'); expect(saved.header.lane).toBe('names-free'); expect(saved.body).toBe('冲突期间正文');
  expect(await page.evaluate(() => (window as any).__wf.calls.filter((c: any) => c.method === 'writeDraft' && c.update.name === 'taken').length)).toBeGreaterThan(0);
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByLabel('工作流名称')).toHaveValue('names-free'); await expect(page.getByLabel('正文 Markdown')).toHaveValue('冲突期间正文');
});
test('cross-window conflict waits for an explicit load-latest or overwrite choice', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf; return wf.seed({ name: 'window', summary: '初始说明', body: '本地正文', files: { 'steps/build.md': '构建' }, header: { format: 1, lane: 'window', summary: '初始说明', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · window' })).toBeVisible();
  await page.evaluate(id => { (window as any).__wf.externalWrite(id, { summary: '另一窗口说明', body: '另一窗口正文' }); }, draftId); await page.getByLabel('说明', { exact: true }).fill('本地修改');
  await expect(page.locator('.wf-foot-status')).toContainText('已在其他窗口更新'); await expect(page.getByRole('button', { name: '载入最新草稿' })).toBeVisible(); await expect(page.getByRole('button', { name: '用本地修改覆盖最新' })).toBeVisible();
  expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('另一窗口说明'); await page.getByRole('button', { name: '用本地修改覆盖最新' }).click();
  const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible(); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('另一窗口说明');
  await dialog.getByRole('button', { name: '确认覆盖' }).click(); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存');
  expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('本地修改'); expect(await page.evaluate(id => (window as any).__wf.draft(id).body, draftId)).toBe('本地正文');
  const overwrite = await page.evaluate(() => (window as any).__wf.calls.filter((c: any) => c.method === 'writeDraft').at(-1)); expect(overwrite.update.ifRevision).toBe(2);
  await page.evaluate(id => { (window as any).__wf.externalWrite(id, { summary: '第三窗口说明', body: '第三窗口正文' }); }, draftId); await page.getByLabel('说明', { exact: true }).fill('本地二');
  await expect(page.locator('.wf-foot-status')).toContainText('已在其他窗口更新'); await page.getByRole('button', { name: '载入最新草稿' }).click();
  await expect(page.getByLabel('说明', { exact: true })).toHaveValue('第三窗口说明'); await expect(page.getByLabel('正文 Markdown')).toHaveValue('第三窗口正文');
  expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('第三窗口说明'); expect(await page.evaluate(() => (window as any).__wf.refreshDirty())).toBe(false);
});

test('a conflict whose latest fetch fails can retry and then choose explicitly', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf; return wf.seed({ name: 'latest', summary: '初始说明', body: '正文', files: { 'steps/build.md': '构建' }, header: { format: 1, lane: 'latest', summary: '初始说明', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · latest' })).toBeVisible(); await page.evaluate(() => { (window as any).__wf.control.failReadDraft = 1; }); await page.evaluate(id => { (window as any).__wf.externalWrite(id, { summary: '远端说明' }); }, draftId); await page.getByLabel('说明', { exact: true }).fill('本地修改');
  await expect(page.locator('.wf-foot-status')).toContainText('读取最新草稿失败'); await expect(page.getByRole('button', { name: '重试读取最新草稿' })).toBeVisible(); await expect(page.getByRole('button', { name: '载入最新草稿' })).toHaveCount(0);
  await page.getByRole('button', { name: '重试读取最新草稿' }).click(); await expect(page.getByRole('button', { name: '载入最新草稿' })).toBeVisible(); await expect(page.getByRole('button', { name: '用本地修改覆盖最新' })).toBeVisible();
  await page.getByRole('button', { name: '载入最新草稿' }).click(); await expect(page.getByLabel('说明', { exact: true })).toHaveValue('远端说明'); expect(await page.evaluate(id => (window as any).__wf.draft(id).summary, draftId)).toBe('远端说明');
});
test('content diffs compare actual baseline, previous and manual content changes', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => {
    const wf = (window as any).__wf, steps = (budget: string, owes: string[]) => [{ id: 'build', run: 'session', brief: 'steps/build.md', budget, owes }];
    const baseHeader = { format: 1, lane: 'diff', summary: '基线说明', max_rework: 2, params: { team: 'old' }, steps: steps('30m', ['file:old']) }, prevHeader = { format: 1, lane: 'diff', summary: '上一说明', max_rework: 3, params: { team: 'mid' }, steps: steps('40m', ['file:mid']) }, curHeader = { format: 1, lane: 'diff', summary: '当前说明', max_rework: 4, params: { team: 'new' }, steps: steps('45m', ['handoff:new']) };
    return wf.seed({ name: 'diff', summary: '当前说明', body: '新正文', files: { 'steps/build.md': '新说明' }, header: curHeader, baseline: { name: 'diff', summary: '基线说明', header: baseHeader, body: '旧正文', files: { 'steps/build.md': '旧说明' } }, previous: { name: 'diff', summary: '上一说明', header: prevHeader, body: '上一正文', files: { 'steps/build.md': '上一说明' } } });
  });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await page.getByText('内容变更对比').click();
  const base = page.getByRole('region', { name: '与基线对比' }), prev = page.getByRole('region', { name: '与上一修订对比' });
  await expect(base).toContainText('说明：基线说明 → 当前说明'); await expect(base).toContainText('修改步骤 build：时限 30m → 45m；owes ["file:old"] → ["handoff:new"]'); await expect(base).toContainText('高级参数 max_rework：2 → 4'); await expect(base).toContainText('高级参数 params：{"team":"old"} → {"team":"new"}'); await expect(base).toContainText('正文 第 1 行：旧正文 → 新正文'); await expect(base).toContainText('说明 steps/build.md 第 1 行：旧说明 → 新说明');
  await expect(prev).toContainText('说明：上一说明 → 当前说明'); await expect(prev).toContainText('修改步骤 build：时限 40m → 45m；owes ["file:mid"] → ["handoff:new"]');
  await page.getByLabel('说明', { exact: true }).fill('手改说明'); await expect(base).toContainText('说明：基线说明 → 手改说明'); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await page.getByText('内容变更对比').click(); await expect(page.getByRole('region', { name: '与基线对比' })).toContainText('说明：基线说明 → 手改说明');
});
test('renaming a step through a colliding prefix leaves other back references intact', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf; return wf.seed({ name: 'prefix', summary: '前缀', body: '', files: { 'steps/build.md': '构建', 'steps/b.md': 'b', 'steps/use.md': '使用' }, header: { format: 1, lane: 'prefix', summary: '前缀', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }, { id: 'b', run: 'session', brief: 'steps/b.md' }, { id: 'use', run: 'session', brief: 'steps/use.md', back: ['b', 'build'] }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · prefix' })).toBeVisible();
  await page.getByRole('button', { name: '1. build' }).click(); await page.getByLabel('步骤名').fill('b'); await page.getByRole('button', { name: '3. use' }).click(); await expect(page.getByLabel('返工到')).toHaveValue('b, build');
  await page.getByRole('button', { name: '1. b' }).click(); await page.getByLabel('步骤名').fill('bu'); await page.getByRole('button', { name: '3. use' }).click(); await expect(page.getByLabel('返工到')).toHaveValue('b, bu');
  await page.getByRole('button', { name: '1. bu' }).click(); await page.getByLabel('步骤名').fill('build-new'); await page.getByRole('button', { name: '3. use' }).click(); await expect(page.getByLabel('返工到')).toHaveValue('b, build-new');
  expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); const draft = await page.evaluate(id => (window as any).__wf.draft(id), draftId); expect(draft.header.steps.map((step: any) => step.id)).toEqual(['build-new', 'b', 'use']); expect(draft.header.steps[2].back).toEqual(['b', 'build-new']);
});
test('beforeunload warns only while draft changes are unsaved', async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => (window as any).__wf.seed({ name: 'leave', summary: '离开', body: '', header: { format: 1, lane: 'leave', summary: '离开', steps: [{ id: 'a', run: 'tool:merge' }] } }));
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · leave' })).toBeVisible();
  const fire = () => page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; });
  expect(await fire()).toBe(false); await page.getByLabel('说明', { exact: true }).fill('未保存'); expect(await fire()).toBe(true); expect(await page.evaluate(() => (window as any).__wf.refreshFlush())).toBe(true); expect(await fire()).toBe(false);
});

for (const phase of [1, 2]) test(`renaming while name-conflict write ${phase} is pending keeps the latest name and saves`, async ({ page }) => {
  await loadWorkflow(page); const draftId = await page.evaluate(() => { const wf = (window as any).__wf; return wf.seed({ name: 'race', summary: '说明', body: '原正文', files: { 'steps/build.md': '构建' }, header: { format: 1, lane: 'race', summary: '说明', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md' }] } }); });
  await page.evaluate(id => { (window as any).__wf.mount({ mode: 'editor', draftId: id }); }, draftId); await expect(page.getByRole('heading', { name: '编辑工作流 · race' })).toBeVisible(); await page.evaluate(() => { const wf = (window as any).__wf; wf.control.takenNames = ['taken']; wf.control.writeDelayMs = 400; });
  await page.getByLabel('工作流名称').fill('taken'); await expect.poll(() => page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'writeDraft').length)).toBeGreaterThanOrEqual(phase);
  await page.getByLabel('工作流名称').fill('race-fixed'); await expect(page.locator('.wf-foot-status [role=status]')).toContainText('草稿已保存', { timeout: 5000 }); expect(await page.evaluate(id => (window as any).__wf.draft(id).name, draftId)).toBe('race-fixed');
  await expect(page.getByLabel('工作流名称')).toHaveValue('race-fixed'); await expect(page.getByRole('alert').filter({ hasText: '草稿名称 taken 已存在' })).toHaveCount(0); expect(await page.evaluate(() => (window as any).__wf.calls.filter((call: any) => call.method === 'writeDraft' && call.update.name === 'race-fixed').length)).toBeGreaterThan(0);
});
