// carries: packages/ui/src/session/Composer.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionPermissions.tsx, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/live/*, packages/ui/src/session/versions/DraftEditor.tsx, packages/ui/src/session/connection/index.ts, packages/ui/src/models/model-controls.tsx, packages/ui/src/workflow/page/workflow-editor.tsx, packages/ui/src/kit/requests/page-client.ts, apps/desktop/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { content as agentContent } from './agents-fixture.ts';
import { box, butler, chip, everywhere, liaison, lockButler, openAgentEditor, openSkillEditor, openWorkflowEditor, permission, post, prepare, reasons, sameControls, started,
  visit, workflow, workflowEditor, world } from './composer-everywhere-fixture.ts';
import { signIn } from './page-fixture.ts';
import { text as skillText } from './skills-fixture.ts';

test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 120_000 });

const later = '还有一句没发';

async function openWorld(page: Page) {
  await post(page, 'reset', world);
  await lockButler(page);
  await prepare(page);
  await signIn(page);
}

test('the same controls in every session', async ({ page }) => {
  await openWorld(page);
  await sameControls(page, everywhere);
});

async function saysWhyNotTheHarness(view: Locator, why: string) {
  await chip(view).click();
  const menu = view.locator('.session-option-menu');
  await expect(menu.getByText(why, { exact: true })).toBeVisible();
  await expect(menu.getByRole('option')).toHaveCount(0);
  await view.page().keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}
async function saysWhyNotThePermission(view: Locator, why: string) {
  await permission(view).click();
  const menu = view.getByRole('menu', { name: /会话权限$/ });
  await expect(menu.getByText(why, { exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitemradio')).toHaveCount(1);
  await view.page().keyboard.press('Escape');
  await expect(menu).toBeHidden();
}
async function changeModel(view: Locator) {
  const model = view.getByRole('button', { name: '选择模型', exact: true });
  await model.click();
  await view.getByRole('option', { name: 'GPT-6.1 Luna' }).click();
  await expect(model).toHaveText('GPT-6.1 Luna');
}

test('what cannot change says why, also after the model is changed', async ({ page }) => {
  await openWorld(page);
  const startedView = await visit(page, started);
  await saysWhyNotTheHarness(startedView, reasons.startedHarness);
  await changeModel(startedView);
  await saysWhyNotTheHarness(startedView, reasons.startedHarness);

  const butlerView = await visit(page, butler);
  await saysWhyNotTheHarness(butlerView, reasons.butlerHarness);
  await saysWhyNotThePermission(butlerView, reasons.butlerPermission);
  await changeModel(butlerView);
  await saysWhyNotTheHarness(butlerView, reasons.butlerHarness);
  await saysWhyNotThePermission(butlerView, reasons.butlerPermission);

  await saysWhyNotThePermission(await visit(page, liaison), reasons.liaisonPermission);
  await saysWhyNotThePermission(await visit(page, workflow), reasons.workflowPermission);
});

test('the harness button stays visible and disabled until the host answers its options', async ({ page }) => {
  await openWorld(page);
  let releaseOptions!: () => void;
  const holdOptions = new Promise<void>(resolve => { releaseOptions = resolve; });
  let held = false;
  await page.route('**/api/agent/started', async route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type === 'get_harness_options' && !held) {
      held = true;
      await holdOptions;
    }
    await route.continue();
  });
  const view = await visit(page, started);
  await expect.poll(() => held).toBe(true);
  await expect(permission(view)).toBeEnabled();
  await expect(chip(view)).toBeVisible();
  await expect(chip(view)).toHaveText('Codex');
  await expect(chip(view)).toBeDisabled();
  const before = await chip(view).boundingBox();

  releaseOptions();
  await expect(chip(view)).toBeEnabled();
  expect(await chip(view).boundingBox()).toEqual(before);
  await saysWhyNotTheHarness(view, reasons.startedHarness);
  await expect(view.locator('.session-composer-hint')).toHaveCount(0);
});

test('changing the model while the first options read is slow still unlocks the harness button with its reason', async ({ page }) => {
  await openWorld(page);
  let releaseOptions!: () => void;
  const holdOptions = new Promise<void>(resolve => { releaseOptions = resolve; });
  let held = false;
  await page.route('**/api/agent/started', async route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type === 'get_harness_options' && !body.catalog && !held) {
      held = true;
      await holdOptions;
    }
    await route.continue();
  });
  try {
    const view = await visit(page, started);
    await expect.poll(() => held).toBe(true);
    await expect(permission(view)).toBeEnabled();
    await expect(chip(view)).toBeDisabled();
    await changeModel(view);
    await expect(chip(view)).toBeEnabled();
    await saysWhyNotTheHarness(view, reasons.startedHarness);
  } finally {
    releaseOptions();
  }
});

test('a failed options read still lets the session pick another harness', async ({ page }) => {
  await openWorld(page);
  let reads = 0;
  await page.route('**/api/agent/price-table', route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type === 'get_harness_options') {
      reads++;
      return route.fulfill({ status: 500, json: { error: 'Harness is unavailable.' } });
    }
    return route.continue();
  });
  const view = await visit(page, everywhere[0]);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(chip(view)).toBeEnabled();
  await chip(view).click();
  await view.getByRole('listbox', { name: '选择 Harness' }).getByRole('option', { name: 'Codex' }).click();
  await expect(view.getByText('下一句起用 Codex，模型和 Effort 用它的默认。')).toBeVisible();
});

test('the workflow editor opens all four groups after an @', async ({ page }) => {
  await openWorld(page);
  const view = await visit(page, workflow);
  await box(view).pressSequentially('@');
  const menu = view.locator('.composer-menu[data-menu="at"]');
  for (const title of ['本机会话', '其他主机', '智能体', '文件']) await expect(menu.getByRole('listbox', { name: title })).toBeAttached();
  await expect(menu.getByRole('listbox', { name: '智能体' })).toContainText('写代码');
});

const prompts = async (page: Page) => (await (await page.request.get('/__fixture/trace')).json() as { type?: string; harness?: string; pathname: string }[])
  .filter(({ type }) => type === 'prompt').map(({ pathname, harness }) => [pathname.split('/').at(-1), harness]);
const said = (view: Locator, text: string) => view.locator('.session-message[data-role="user"]').filter({ hasText: text });
const send = (view: Locator) => view.getByRole('button', { name: '发送', exact: true });

async function goesOnInCodex(page: Page, { open, written }: { open: (page: Page) => Promise<Locator>; written: (page: Page) => Locator }) {
  await openWorld(page);
  const answered = page.waitForResponse(response => /\/api\/(lanes\/sessions|agent\/new)$/.test(new URL(response.url()).pathname));
  const view = await open(page);
  const { sessionId } = await (await answered).json() as { sessionId: string };
  await written(page).fill('右边写了一半');
  await expect(chip(view)).toBeEnabled();

  await chip(view).click();
  await view.getByRole('listbox', { name: '选择 Harness' }).getByRole('option', { name: 'Codex' }).click();
  await expect(view.getByText('下一句起用 Codex，模型和 Effort 用它的默认。')).toBeVisible();
  await expect(view.getByRole('button', { name: '选择模型' })).toHaveCount(0);
  await post(page, 'row', { id: sessionId, hold: true });
  await box(view).fill('接着改');
  await send(view).click();
  await expect(view.getByText('正在换到 Codex…')).toBeVisible();
  await box(view).fill(later);
  await post(page, 'switch-go', { id: sessionId });
  await expect(view.getByText('正在换到 Codex…')).toHaveCount(0);
  await expect(said(view, '接着改')).toHaveCount(1);
  await expect(view.getByText('从这里起用 Codex', { exact: true })).toHaveCount(1);
  await expect(box(view)).toHaveValue(later);
  await expect(written(page)).toHaveValue('右边写了一半');
  await post(page, 'release', { id: 'switched-1' });

  await expect(chip(view)).toBeEnabled();
  await expect(chip(view)).toHaveText('Codex');
  await expect(view.getByRole('button', { name: '选择模型' })).toBeVisible();
  await send(view).click();
  await expect.poll(() => prompts(page)).toEqual([[sessionId, 'codex'], ['switched-1', undefined]]);
  await expect(said(view, later)).toHaveCount(1);
  await post(page, 'release', { id: 'switched-1' });

  await view.getByRole('button', { name: '返回列表' }).click();
  await expect(view).toHaveCount(0);
  const again = await open(page);
  await expect(said(again, '接着改')).toHaveCount(1);
  await expect(chip(again)).toHaveText('Codex');
}

test('words sent while an editor changes its harness, and the cursor, go along to the new session', async ({ page }) => {
  await openWorld(page);
  const view = await openAgentEditor(page);
  await expect(chip(view)).toBeEnabled();
  await chip(view).click();
  await view.getByRole('listbox', { name: '选择 Harness' }).getByRole('option', { name: 'Codex' }).click();
  await post(page, 'row', { id: 'chat', hold: true });
  await box(view).fill('接着改');
  await send(view).click();
  await expect(view.getByText('正在换到 Codex…')).toBeVisible();
  await box(view).fill('再加一条');
  await box(view).press('Enter');
  await expect(view.getByRole('list', { name: '待发送的消息' })).toContainText('再加一条');
  await box(view).fill('开头结尾');
  await box(view).focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await post(page, 'switch-go', { id: 'chat' });
  await expect(view.getByText('从这里起用 Codex', { exact: true })).toBeVisible();
  await expect(box(view)).toBeFocused();
  await expect(box(view)).toHaveValue('开头结尾');
  await page.keyboard.type('中间');
  await expect(box(view)).toHaveValue('开头中间结尾');
  await post(page, 'release', { id: 'switched-1' });
  await expect(said(view, '再加一条')).toHaveCount(1);
  await expect.poll(() => prompts(page)).toEqual([['chat', 'codex'], ['switched-1', undefined]]);
});

test('the workflow editor goes on in another harness', async ({ page }) => {
  await goesOnInCodex(page, { open: openWorkflowEditor, written: page => workflowEditor(page).getByRole('textbox', { name: '工作流正文 Markdown' }) });
});

test('the agent editor goes on in another harness', async ({ page }) => {
  await goesOnInCodex(page, { open: openAgentEditor, written: page => agentContent(page).getByRole('textbox', { name: '提示词', exact: true }) });
});

test('the skill editor goes on in another harness', async ({ page }) => {
  await goesOnInCodex(page, { open: openSkillEditor, written: skillText });
});
