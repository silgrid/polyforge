// carries: v0.3.0/client/src/renderer/SettingsView.tsx v0.3.0/client/src/renderer/settings/ConnectionForm.tsx v0.3.0/client/src/renderer/settings/ProviderKeyForm.tsx v0.3.0/client/src/renderer/settings/SettingsModels.tsx v0.3.0/client/src/renderer/settings/SettingsOnboarding.tsx v0.3.0/client/src/renderer/settings/SettingsWorkstationAdd.tsx v0.3.0/client/src/renderer/settings/feedback.tsx v0.3.0/client/src/renderer/settings/settings-connections.css v0.3.0/client/src/renderer/settings/workstation-connections-client.ts v0.3.0/client/src/renderer/settings-view.css v0.3.0/workstation/service/model-connections.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createVite } from 'vite';
import { HttpError, json, readJson } from '../../workstation/service/http.ts';
import { createModelConnections, maxModelConnectionsRequestBytes } from '../../workstation/service/model-connections.ts';
import { createSettingsService } from '../../workstation/service/settings-service.ts';

const route = '/api/settings/connections';
const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/model-connections-fixture.tsx"></script></html>';

/** Serves the fixture page against the real connection writer and the real Pi auth.json projection. */
async function withFixture(run: (fx: { origin: string; root: string; piDir: string; claudeDir: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'pf-browser-connections-'));
  // Pi and Claude keep their configuration in the default places under HOME (~/.pi/agent, ~/.claude).
  const piDir = join(root, '.pi', 'agent');
  const claudeDir = join(root, '.claude');
  const piBin = join(root, 'pi-version');
  const claudeBin = join(root, 'claude-version');
  const env = { HOME: root, PF_STATION_PI: piBin, PF_STATION_CLAUDE: claudeBin };
  const inheritedAuth = ['PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
  const previous = [...Object.keys(env), ...inheritedAuth].map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  for (const key of inheritedAuth) delete process.env[key];
  let vite: Awaited<ReturnType<typeof createVite>> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  try {
    await writeFile(piBin, '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("1.4.0"); else process.exit(7);\n', { mode: 0o700 });
    await writeFile(claudeBin, '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("2.1.326"); else process.exit(7);\n', { mode: 0o700 });
    // No pf here: no capability tier or lane step names a model.
    const connections = createModelConnections({ state: root, cwd: root, modelReferences: async () => [] });
    // No pf or Pi probe: the settings read only projects auth.json, like a workstation without a daemon.
    const settings = createSettingsService({ bin: '', cwd: root, probePi: false });
    const frontend = vite = await createVite({ configFile: false, esbuild: { jsx: 'automatic' }, server: { middlewareMode: true, ws: false, watch: null } });
    server = createServer(async (req, res) => {
      if (req.url === '/' || req.url?.startsWith('/?')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (req.url === route || req.url === '/api/settings') {
        try {
          if (req.url === '/api/settings') json(res, 200, await settings.read(() => {}));
          else if (req.method === 'GET') json(res, 200, connections.read());
          else if (req.method === 'POST') json(res, 200, await connections.write(await readJson(req, maxModelConnectionsRequestBytes)));
          else json(res, 405, { error: 'Method not allowed' });
        } catch (error) {
          if (error instanceof HttpError) json(res, error.status, { error: error.message });
          else json(res, 500, { error: 'Fixture error' });
        }
      } else frontend.middlewares(req, res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    await run({ origin: `http://127.0.0.1:${address.port}`, root, piDir, claudeDir });
  } finally {
    await vite?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const posted = (page: Page) => page.waitForResponse(response => response.url().endsWith(route) && response.request().method() === 'POST');

test('third-party connection forms isolate native config by Harness without returning credentials', async ({ page }) => {
  await withFixture(async ({ origin, piDir, claudeDir }) => {
    const piKey = 'fixture-pi-browser-secret';
    const claudeKey = 'fixture-claude-browser-secret';
    const piName = '团队 Pi 网关';
    const renamedPi = '团队 Pi 网关二';
    const claudeName = '团队 Claude 网关';
    const piConfigPath = join(piDir, 'models.json');
    const claudeConfigPath = join(claudeDir, 'settings.json');
    await page.goto(origin);
    const list = page.getByRole('navigation', { name: 'Harness 列表', exact: true });
    const pi = list.getByRole('button', { name: 'Pi', exact: true });
    const claude = list.getByRole('button', { name: 'Claude Code', exact: true });
    const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
    const models = page.getByRole('region', { name: '模型列表管理', exact: true });
    const add = auth.getByRole('button', { name: '添加连接', exact: true });
    const thirdParty = auth.getByRole('button', { name: /^第三方 API/ });
    const form = auth.getByRole('region', { name: '添加第三方 API', exact: true });
    const connection = (name: string) => auth.getByText(name);
    const savedModel = () => page.waitForResponse(response => response.url().endsWith(route) && response.request().method() === 'POST');
    const piGroup = (name: string) => models.getByRole('region', { name: `已配置连接 · ${name}`, exact: true });
    const piModel = models.locator('summary').filter({ hasText: 'fixture-chat' });
    const protocol = form.getByRole('combobox', { name: '接口协议', exact: true });
    const addressField = form.getByLabel('接口地址');
    const piAddress = 'http://gateway.example.invalid:8080/v1';
    const claudeAddress = 'http://claude-gateway.example.invalid:8181';
    await expect(pi).toHaveAttribute('aria-pressed', 'true');
    await add.click();
    await thirdParty.click();
    await expect(protocol).toHaveValue('openai-completions');
    await expect(protocol).toBeDisabled();
    await expect(protocol.getByRole('option')).toHaveText(['OpenAI 兼容（Pi）']);
    await form.getByRole('button', { name: '取消' }).click();
    await claude.click();
    await add.click();
    await expect(protocol).toHaveValue('anthropic-messages');
    await expect(protocol).toBeDisabled();
    await expect(form.getByLabel('模型 ID')).toHaveCount(0);
    await form.getByRole('button', { name: '取消' }).click();
    await pi.click();
    await add.click();
    await thirdParty.click();
    await form.getByLabel('显示名称').fill(piName);
    await addressField.fill(piAddress);
    await expect(form.getByText('HTTP 会以明文传输 API Key 和会话内容。')).toBeVisible();
    await expect(form.getByLabel('模型 ID')).toHaveCount(0);
    await form.getByLabel(/API Key/).fill(piKey);
    const saved = savedModel();
    await form.getByRole('button', { name: '添加连接' }).click();
    const receipt = await saved;
    expect(receipt.status()).toBe(200);
    expect(receipt.request().postDataJSON()).not.toHaveProperty('modelId');
    expect(await receipt.text()).not.toContain(piKey);
    const { id, version } = (await receipt.json()).connections[0];
    await expect(pi).toHaveAttribute('aria-pressed', 'true');
    await expect(connection(piName)).toBeVisible();
    await expect(piGroup(piName).getByText('此连接尚未添加模型。')).toBeVisible();
    expect(await readFile(piConfigPath, 'utf8')).toContain(piKey);
    await piGroup(piName).getByRole('button', { name: '添加模型' }).click();
    const modelForm = piGroup(piName).getByRole('form', { name: '添加模型' });
    await modelForm.getByLabel('模型 ID').fill('fixture-chat');
    const modelSaved = savedModel();
    await modelForm.getByRole('button', { name: '添加模型' }).click();
    const modelReceipt = await modelSaved;
    expect(modelReceipt.status()).toBe(200);
    expect(modelReceipt.request().postDataJSON()).toEqual({ action: 'add-model', id, version, modelId: 'fixture-chat' });
    await expect(piModel).toBeVisible();
    await page.reload();
    await expect(piModel.getByText('推理能力未知', { exact: true })).toBeVisible();
    await expect(connection(piName)).toBeVisible();
    await expect(auth.getByText('最近核验：', { exact: false })).toHaveCount(0);
    await auth.getByRole('button', { name: '核验配置', exact: true }).click();
    await expect(auth.getByText('最近核验：', { exact: false })).toBeVisible();
    await auth.getByRole('button', { name: '编辑连接', exact: true }).click();
    const editor = auth.getByRole('region', { name: '编辑连接', exact: true });
    const key = editor.getByLabel(/API Key/);
    const editProtocol = editor.getByRole('combobox', { name: '接口协议', exact: true });
    await expect(editProtocol).toHaveValue('openai-completions');
    await expect(editProtocol).toBeDisabled();
    await expect(editor.getByLabel('模型 ID')).toHaveCount(0);
    await expect(key).toHaveValue('');
    await expect(key).not.toHaveAttribute('required');
    await editor.getByLabel('接口地址').fill('http://gateway.example.invalid:8181/v1');
    await expect(key).toHaveAttribute('required');
    await editor.getByLabel('接口地址').fill(piAddress);
    await editor.getByLabel('显示名称').fill(renamedPi);
    const edited = savedModel();
    await editor.getByRole('button', { name: '保存连接' }).click();
    const editReceipt = await edited;
    expect(editReceipt.status()).toBe(200);
    expect(editReceipt.request().postDataJSON()).not.toHaveProperty('modelId');
    await expect(connection(renamedPi)).toBeVisible();
    await expect(piModel).toBeVisible();
    const piConfig = await readFile(piConfigPath, 'utf8');
    expect(piConfig).toContain(piKey);

    await claude.click();
    await add.click();
    await expect(thirdParty).toHaveCount(0);
    await expect(protocol).toHaveValue('anthropic-messages');
    await expect(form.getByLabel('模型 ID')).toHaveCount(0);
    await form.getByLabel('显示名称').fill(claudeName);
    await addressField.fill(claudeAddress);
    await form.getByLabel(/API Key/).fill(claudeKey);
    await form.getByRole('button', { name: '添加连接' }).click();
    await expect(claude).toHaveAttribute('aria-pressed', 'true');
    await expect(connection(claudeName)).toBeVisible();
    await expect(connection(renamedPi)).toHaveCount(0);
    await expect(piModel).toHaveCount(0);
    await expect(models.getByRole('button', { name: '添加模型' })).toHaveCount(0);
    await expect(add).toHaveCount(0);
    await expect(models.getByText('工作站未返回 Claude Code 原生模型目录。')).toBeVisible();
    expect(JSON.parse(await readFile(claudeConfigPath, 'utf8')).env).toEqual({
      ANTHROPIC_AUTH_TOKEN: claudeKey, ANTHROPIC_BASE_URL: claudeAddress,
    });
    expect(await readFile(piConfigPath, 'utf8')).toBe(piConfig);
    const reply = await page.request.get(`${origin}${route}`);
    expect(reply.ok()).toBe(true);
    const body = await reply.text();
    expect(body).not.toContain(piKey);
    expect(body).not.toContain(claudeKey);
    expect(JSON.parse(body).connections).toEqual([
      expect.objectContaining({ name: renamedPi, harness: 'pi', protocol: 'openai-completions',
        models: [{ id: 'fixture-chat', name: 'fixture-chat', enabled: true }] }),
      expect.objectContaining({ name: claudeName, harness: 'claude', protocol: 'anthropic-messages' }),
    ]);

    await pi.click();
    await expect(connection(claudeName)).toHaveCount(0);
    await expect(connection(renamedPi)).toBeVisible();
    await expect(piModel).toBeVisible();
    await claude.click();
    await expect(connection(claudeName)).toBeVisible();
    await expect(connection(renamedPi)).toHaveCount(0);
  });
});

test('Pi connection picker, preset key, model parameters, enable switch, draft guard and onboarding', async ({ page }) => {
  await withFixture(async ({ origin, root, piDir }) => {
    const dialog = page.getByRole('dialog', { name: 'Client App 设置' });
    const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
    const models = page.getByRole('region', { name: '模型列表管理', exact: true });
    const footer = dialog.locator('.pf-settings-footer');
    const feedback = footer.getByRole('status');
    const add = auth.getByRole('button', { name: '添加连接', exact: true });
    const form = auth.getByRole('region', { name: '添加第三方 API', exact: true });
    const modelsPath = join(piDir, 'models.json');
    const authPath = join(piDir, 'auth.json');
    await page.goto(origin);

    // A typed draft is guarded on navigation; an explicit cancel is not.
    await add.click();
    const picker = auth.getByRole('region', { name: '选择连接方式' });
    await expect(picker.getByRole('button')).toHaveText([/第三方 API/, /预设服务商 API Key/, '取消']);
    await picker.getByRole('button', { name: /^第三方 API/ }).click();
    await form.getByLabel('显示名称').fill('草稿网关');
    await expect(footer.getByText('新连接尚未添加')).toBeVisible();
    await dialog.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '常规', exact: true }).click();
    const discard = page.getByRole('dialog', { name: '放弃连接草稿？' });
    await expect(discard).toBeVisible();
    await discard.getByRole('button', { name: '继续编辑' }).click();
    await expect(discard).toBeHidden();
    await expect(form.getByLabel('显示名称')).toHaveValue('草稿网关');
    await page.getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Claude Code', exact: true }).click();
    await discard.getByRole('button', { name: '放弃并继续' }).click();
    await expect(page.getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Claude Code', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(footer.getByText('新连接尚未添加')).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Pi', exact: true }).click();
    await expect(form).toHaveCount(0);

    await add.click();
    await auth.getByRole('button', { name: /^第三方 API/ }).click();
    await form.getByLabel('显示名称').fill('团队网关');
    await form.getByLabel('接口地址').fill('https://gateway.example.invalid/v1');
    await form.getByLabel(/API Key/).fill('fixture-pi-browser-secret');
    await form.getByRole('button', { name: '添加连接' }).click();
    await expect(feedback).toHaveText('连接已添加');
    const group = models.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
    await group.getByRole('button', { name: '添加模型' }).click();
    await group.getByRole('form', { name: '添加模型' }).getByLabel('模型 ID').fill('fixture-chat');
    await group.getByRole('form', { name: '添加模型' }).getByRole('button', { name: '添加模型' }).click();
    await expect(feedback).toHaveText('模型已添加');
    const [id] = Object.keys(JSON.parse(await readFile(modelsPath, 'utf8')).providers);

    // Model parameters are written to Pi's models.json fields and read back.
    await group.locator('summary').filter({ hasText: 'fixture-chat' }).click();
    const parameters = group.getByRole('form', { name: 'fixture-chat · 模型参数' });
    await parameters.getByLabel('上下文长度（tokens）').fill('0');
    await parameters.getByRole('button', { name: '保存模型参数' }).click();
    await expect(parameters.getByRole('alert')).toHaveText('上下文长度须为正整数，或留空。');
    await parameters.getByLabel('上下文长度（tokens）').fill('200000');
    await parameters.getByRole('combobox', { name: '图片输入' }).selectOption('true');
    for (const level of ['低', '高', '极高']) await parameters.getByRole('checkbox', { name: level, exact: true }).check();
    const metadataSaved = posted(page);
    await parameters.getByRole('button', { name: '保存模型参数' }).click();
    const metadataReceipt = await metadataSaved;
    expect(metadataReceipt.request().postDataJSON()).toEqual({ action: 'set-model-metadata', id, version: expect.any(String),
      modelId: 'fixture-chat', contextTokens: 200000, imageInput: true, efforts: ['low', 'high', 'xhigh'] });
    await expect(feedback).toHaveText('fixture-chat 的参数已保存');
    await expect(group.locator('summary').filter({ hasText: 'fixture-chat' }).getByText('支持推理', { exact: true })).toBeVisible();
    await expect(parameters.getByLabel('上下文长度（tokens）')).toHaveValue('200000');
    await expect(parameters.getByRole('checkbox', { name: '中', exact: true })).not.toBeChecked();
    await expect(parameters.getByRole('checkbox', { name: '极高', exact: true })).toBeChecked();
    await page.screenshot({ path: test.info().outputPath('client-model-parameters.png') });
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[id].models).toEqual([{ id: 'fixture-chat', contextWindow: 200000,
      input: ['text', 'image'], reasoning: true, thinkingLevelMap: { off: null, minimal: null, medium: null, xhigh: 'xhigh' } }]);

    // Disabling removes the model from Pi's list but keeps its parameters for re-enabling.
    const toggled = posted(page);
    await group.getByRole('button', { name: '停用 fixture-chat' }).click();
    expect((await toggled).request().postDataJSON()).toMatchObject({ action: 'set-model-enabled', modelId: 'fixture-chat', enabled: false });
    await expect(feedback).toHaveText('已停用 fixture-chat');
    await expect(group.getByText('已停用', { exact: true })).toBeVisible();
    await expect(parameters).toHaveCount(0);
    const parked = JSON.parse(await readFile(modelsPath, 'utf8')).providers[id];
    expect(parked.models).toEqual([]);
    expect(parked.polyforgeConnection.disabledModels).toEqual([expect.objectContaining({ id: 'fixture-chat', contextWindow: 200000 })]);
    await group.getByRole('button', { name: '启用 fixture-chat' }).click();
    await expect(feedback).toHaveText('已启用 fixture-chat');
    await expect(group.getByRole('button', { name: '停用 fixture-chat' })).toBeVisible();
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[id].models).toEqual([expect.objectContaining({ id: 'fixture-chat', contextWindow: 200000 })]);
    await writeFile(join(root, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: id, id: 'fixture-chat' } } } }));
    await group.getByRole('button', { name: '停用 fixture-chat' }).click();
    await expect(group.getByRole('alert')).toHaveText('此模型是新会话默认值。请先在「默认值」中改用其他模型，再停用。');

    // A preset provider key goes to Pi's auth.json and never comes back.
    const providerKey = 'fixture-provider-browser-secret';
    await add.click();
    await auth.getByRole('button', { name: /^预设服务商 API Key/ }).click();
    const keyForm = auth.getByRole('region', { name: '添加预设服务商 API Key' });
    await keyForm.getByRole('combobox', { name: '预设服务商' }).selectOption('deepseek');
    await keyForm.getByLabel('API Key').fill(providerKey);
    const keySaved = posted(page);
    await keyForm.getByRole('button', { name: '添加连接' }).click();
    const keyReceipt = await keySaved;
    expect(keyReceipt.request().postDataJSON()).toEqual({ action: 'set-provider-key', provider: 'deepseek', apiKey: providerKey });
    expect(await keyReceipt.text()).not.toContain(providerKey);
    await expect(feedback).toHaveText('DeepSeek API Key 已保存');
    await expect(keyForm).toHaveCount(0);
    expect(JSON.parse(await readFile(authPath, 'utf8'))).toEqual({ deepseek: { type: 'api_key', key: providerKey } });
    const update = auth.getByRole('button', { name: '更新 DeepSeek API Key' });
    await expect(update).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('client-provider-key.png') });
    expect(await (await page.request.get(`${origin}/api/settings`)).text()).not.toContain(providerKey);
    await update.click();
    const updateForm = auth.getByRole('region', { name: '更新 DeepSeek API Key' });
    await expect(updateForm.getByRole('combobox', { name: '预设服务商' })).toBeDisabled();
    await expect(updateForm.getByLabel('API Key')).toHaveValue('');
    await updateForm.getByRole('button', { name: '取消' }).click();

    // The three-step guide opens from 常规 and hands over to the settings pages.
    await dialog.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '常规', exact: true }).click();
    await dialog.getByRole('button', { name: '入门与演示' }).click();
    await dialog.getByRole('button', { name: '打开引导' }).click();
    const guide = page.getByRole('dialog', { name: '首次使用' });
    await expect(guide.getByRole('listitem')).toHaveCount(3);
    await expect(guide.getByRole('heading', { level: 3 })).toHaveText(['1. 连接工作站已完成', '2. 连接账号或 API', '3. 打开第一个会话']);
    await expect(guide.getByRole('button', { name: '新建会话' })).toBeDisabled();
    await guide.getByRole('button', { name: '管理连接' }).click();
    await expect(guide).toBeHidden();
  });
});

const harnessDraftLocators = (page: Page) => {
  const dialog = page.getByRole('dialog', { name: 'Client App 设置' });
  const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
  return {
    dialog, auth,
    footer: dialog.locator('.pf-settings-footer'),
    discard: page.getByRole('dialog', { name: '放弃连接草稿？' }),
    category: (name: string) => dialog.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true }),
    harness: (name: string) => page.getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name, exact: true }),
  };
};

test('discarding a draft by leaving Harness clears the hidden form and guards the next draft again', async ({ page }) => {
  await withFixture(async ({ origin }) => {
    const { auth, footer, discard, category } = harnessDraftLocators(page);
    const form = auth.getByRole('region', { name: '添加第三方 API', exact: true });
    await page.goto(origin);
    await auth.getByRole('button', { name: '添加连接', exact: true }).click();
    await auth.getByRole('button', { name: /^第三方 API/ }).click();
    await form.getByLabel('显示名称').fill('草稿网关');
    await form.getByLabel('接口地址').fill('https://draft.example.invalid/v1');
    await category('能力档').click();
    await discard.getByRole('button', { name: '放弃并继续' }).click();
    await expect(category('能力档')).toHaveAttribute('aria-current', 'page');
    await expect(footer.getByText('新连接尚未添加')).toHaveCount(0);

    // The Harness page stays mounted while hidden; it comes back clean.
    await category('Harness').click();
    await expect(form).toHaveCount(0);
    await auth.getByRole('button', { name: '添加连接', exact: true }).click();
    await auth.getByRole('button', { name: /^第三方 API/ }).click();
    await expect(form.getByLabel('显示名称')).toHaveValue('');
    await expect(form.getByLabel('接口地址')).toHaveValue('');
    await expect(footer.getByText('新连接尚未添加')).toHaveCount(0);

    // The same note registers again on the next edit, so leaving asks again.
    await form.getByLabel('显示名称').fill('第二份草稿');
    await expect(footer.getByText('新连接尚未添加')).toBeVisible();
    await category('常规').click();
    await expect(discard).toBeVisible();
    await discard.getByRole('button', { name: '继续编辑' }).click();
    await expect(form.getByLabel('显示名称')).toHaveValue('第二份草稿');
    await expect(category('Harness')).toHaveAttribute('aria-current', 'page');
  });
});

test('discarding a preset key draft by switching Harness clears it, and a new draft is guarded again', async ({ page }) => {
  await withFixture(async ({ origin }) => {
    const { auth, footer, discard, category, harness } = harnessDraftLocators(page);
    const keyForm = auth.getByRole('region', { name: '添加预设服务商 API Key', exact: true });
    await page.goto(origin);
    await auth.getByRole('button', { name: '添加连接', exact: true }).click();
    await auth.getByRole('button', { name: /^预设服务商 API Key/ }).click();
    await keyForm.getByRole('combobox', { name: '预设服务商' }).selectOption('deepseek');
    await keyForm.getByLabel('API Key').fill('fixture-discarded-key');
    await harness('Claude Code').click();
    await discard.getByRole('button', { name: '放弃并继续' }).click();
    await expect(harness('Claude Code')).toHaveAttribute('aria-pressed', 'true');
    await expect(footer.getByText('新连接尚未添加')).toHaveCount(0);
    await harness('Pi').click();
    await expect(keyForm).toHaveCount(0);

    await auth.getByRole('button', { name: '添加连接', exact: true }).click();
    await auth.getByRole('button', { name: /^预设服务商 API Key/ }).click();
    await expect(keyForm.getByLabel('API Key')).toHaveValue('');
    await keyForm.getByRole('combobox', { name: '预设服务商' }).selectOption('openai');
    await expect(footer.getByText('新连接尚未添加')).toBeVisible();
    await category('能力档').click();
    await expect(discard).toBeVisible();
    await discard.getByRole('button', { name: '放弃并继续' }).click();
    await category('Harness').click();
    await expect(keyForm).toHaveCount(0);
  });
});

test('a managed model restores Pi\'s default thinking levels', async ({ page }) => {
  await withFixture(async ({ origin, piDir }) => {
    const provider = 'polyforge-11111111-1111-4111-8111-111111111111';
    const address = 'https://gateway.example.invalid/v1';
    const modelsPath = join(piDir, 'models.json');
    await mkdir(piDir, { recursive: true, mode: 0o700 });
    await writeFile(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: address, api: 'openai-completions',
      apiKey: 'fixture-pi-browser-secret', models: [{ id: 'deep-chat', reasoning: true, thinkingLevelMap: { off: null, xhigh: 'xhigh' } }],
      polyforgeConnection: { name: '团队网关', address, modelIds: ['deep-chat'] } } } }), { mode: 0o600 });
    const dialog = page.getByRole('dialog', { name: 'Client App 设置' });
    const group = page.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
    const parameters = group.getByRole('form', { name: 'deep-chat · 模型参数' });
    const piDefault = parameters.getByRole('checkbox', { name: '沿用 Pi 默认', exact: true });
    await page.goto(origin);
    await group.locator('summary').filter({ hasText: 'deep-chat' }).click();
    await expect(piDefault).not.toBeChecked();
    await expect(parameters.getByRole('checkbox', { name: '极高', exact: true })).toBeChecked();
    await expect(parameters.getByRole('checkbox', { name: '关闭', exact: true })).not.toBeChecked();

    await piDefault.check();
    for (const level of ['关闭', '中', '极高']) await expect(parameters.getByRole('checkbox', { name: level, exact: true })).not.toBeChecked();
    const saved = page.waitForResponse(response => response.url().endsWith(route) && response.request().method() === 'POST');
    await parameters.getByRole('button', { name: '保存模型参数' }).click();
    expect((await saved).request().postDataJSON()).toEqual({ action: 'set-model-metadata', id: provider, version: expect.any(String),
      modelId: 'deep-chat', efforts: null });
    await expect(dialog.locator('.pf-settings-footer').getByRole('status')).toHaveText('deep-chat 的参数已保存');
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[provider].models).toEqual([{ id: 'deep-chat' }]);
    await expect(piDefault).toBeChecked();
    await expect(parameters.getByRole('button', { name: '保存模型参数' })).toBeDisabled();

    // Unchecking it starts an explicit list: none checked writes reasoning false.
    await piDefault.uncheck();
    await expect(parameters.getByRole('button', { name: '保存模型参数' })).toBeEnabled();
    await piDefault.check();
    await expect(parameters.getByRole('button', { name: '保存模型参数' })).toBeDisabled();
  });
});

test('a Docker workstation opens with its name, address and key, and the key stays out of the command and logs', async ({ page }) => {
  await withFixture(async ({ origin }) => {
    const logs: string[] = [];
    page.on('console', message => logs.push(message.text()));
    const add = page.getByRole('dialog', { name: '添加远程工作站' });
    const open = add.getByRole('button', { name: '添加并打开' });
    await page.goto(`${origin}/?page=workstation-add`);
    await expect(add.getByRole('button', { name: '新建 Docker 工作站' })).toHaveAttribute('aria-pressed', 'true');
    const secret = add.getByLabel('密钥', { exact: true });
    await expect(secret).toHaveAttribute('type', 'password');
    const key = await secret.inputValue();
    expect(key.length).toBeGreaterThanOrEqual(32);
    await add.getByLabel('工作站名称').fill('办公室 Linux');
    await expect(open).toBeDisabled();
    await add.getByRole('combobox', { name: '协议' }).selectOption('https');
    await add.getByLabel('工作站地址').fill('Office.Example.com');
    await add.getByLabel('对外端口').fill('9443');
    const command = add.getByLabel('安装命令');
    await expect(command).toContainText("--scheme https --host 'office.example.com' --port 9443");
    expect(await command.textContent()).not.toContain(key);

    // A failed open keeps the key the installer used, so the operator can retry.
    await open.click();
    await expect(add.getByRole('alert')).toHaveText('无法连接 https://office.example.com:9443/');
    await expect(secret).toHaveValue(key);
    await open.click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { openedWorkstations: unknown[] }).openedWorkstations.length)).toBe(2);
    const input = { name: '办公室 Linux', address: 'https://office.example.com:9443/', auth: 'cookie', password: key };
    expect(await page.evaluate(() => (window as unknown as { openedWorkstations: unknown[] }).openedWorkstations)).toEqual([input, input]);
    await expect(add.getByRole('alert')).toHaveCount(0);
    expect(logs.join('\n')).not.toContain(key);
  });
});
