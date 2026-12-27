// carries: apps/desktop/src/renderer/SettingsView.tsx packages/ui/src/settings/settings/ConnectionForm.tsx packages/ui/src/settings/settings/SettingsModels.tsx packages/ui/src/settings/settings/ModelPicker.tsx packages/ui/src/kit/settings/connection-types.ts packages/ui/src/settings/settings/connections.css packages/ui/src/kit/settings/inline.tsx packages/ui/src/settings/settings/workstation-connections-client.ts apps/desktop/src/renderer/settings-view.css packages/settings/src/model-connections.ts apps/station/src/settings/settings-service.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { goToSettings, pickSettings } from './settings-nav.ts';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createVite } from 'vite';
import { json, readJson } from '../../station/src/http.ts';
import { pageFailure } from '../../station/src/faces/http.ts';
import {
  createModelConnections, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes,
} from '@polyforge/settings/service';
import { createSettingsService } from '../../station/src/settings/settings-service.ts';
import { createHarnesses } from '@polyforge/session';
import { offlinePf, withRegistry } from '../../station/src/assemble.ts';

const route = '/api/settings/connections';
const probeRoute = '/api/settings/connections/models';
const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="root"></div>' +
  '<script type="module" src="/test/model-connections-fixture.tsx"></script></html>';

/**
 * The fake gateway under `${origin}/gateway`: any `GET …/models` beneath it answers `{ data: models }` with `status`; a
 * request with anthropic-version gets an Anthropic page (has_more: false, last_id).
 */
type FixtureGateway = { status?: number; models?: readonly Record<string, unknown>[] };
/** One request the fake gateway received, with the headers a check or a probe sends. */
type GatewayRequest = { path: string; authorization?: string; apiKey?: string; anthropicVersion?: string };
// An OpenRouter-style list: context_length and architecture.input_modalities prefill the picked models.
const gatewayModels: readonly Record<string, unknown>[] = [
  { id: 'fixture-chat', name: 'Fixture Chat', context_length: 128_000, architecture: { input_modalities: ['text', 'image'] } },
  { id: 'fixture-coder', context_length: 64_000, architecture: { input_modalities: ['text'] } },
  { id: 'fixture-plain' },
];
type Fixture = {
  origin: string; root: string; piDir: string; claudeDir: string;
  /** `${origin}/gateway`: the Anthropic address as is; the OpenAI protocols' address usually adds /v1. */
  gateway: string;
  setGateway: (next: FixtureGateway) => void;
  gatewayRequests: GatewayRequest[];
};

/** Serves the fixture page against the real connection writer, the real Pi auth.json projection and a fake gateway. */
async function withFixture(run: (fx: Fixture) => Promise<void>) {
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
  let gateway: FixtureGateway = {};
  const gatewayRequests: GatewayRequest[] = [];
  try {
    // The harnesses' version check (harnesses.ts ready, as station.ts passes it) runs these: `pi --offline --version`.
    const minimumHarnessVersions = { pi: '1.4.0', claude: '2.1.326' };
    for (const [bin, version] of [[piBin, minimumHarnessVersions.pi], [claudeBin, minimumHarnessVersions.claude]]) {
      await writeFile(bin, `#!/usr/bin/env node\nif (process.argv.at(-1) === "--version") console.log("${version}"); else process.exit(7);\n`, { mode: 0o700 });
    }
    // Created once the server listens: the gateway is on the fixture's own loopback origin.
    let connections: ReturnType<typeof createModelConnections> | undefined;
    // No engine and no Pi probe: the settings read only projects auth.json, like a workstation without a running engine.
    const settings = createSettingsService({ pf: withRegistry(offlinePf()), cwd: root, selectPi: () => undefined });
    const frontend = vite = await createVite({ configFile: false, esbuild: { jsx: 'automatic' }, server: { middlewareMode: true, ws: false, watch: null } });
    server = createServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.url === '/' || req.url?.startsWith('/?')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (path.startsWith('/gateway/') && path.endsWith('/models')) {
        const header = (name: string) => typeof req.headers[name] === 'string' ? req.headers[name] as string : undefined;
        gatewayRequests.push({ path: req.url!, authorization: header('authorization'), apiKey: header('x-api-key'),
          anthropicVersion: header('anthropic-version') });
        const models = gateway.models ?? gatewayModels;
        const body = header('anthropic-version')
          ? { data: models, has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null }
          : { object: 'list', data: models };
        json(res, gateway.status ?? 200, gateway.status && gateway.status >= 400 ? { error: { message: 'fixture gateway refusal' } } : body);
      } else if (req.url === route || req.url === probeRoute || req.url === '/api/settings') {
        try {
          if (!connections) throw new Error('Fixture not ready');
          if (req.url === '/api/settings') json(res, 200, await settings.read(() => {}));
          else if (req.url === probeRoute) {
            if (req.method === 'POST') json(res, 200, await connections.probe(await readJson(req, maxModelProbeRequestBytes)));
            else json(res, 405, { error: 'Method not allowed' });
          } else if (req.method === 'GET') json(res, 200, connections.read());
          else if (req.method === 'POST') json(res, 200, await connections.write(await readJson(req, maxModelConnectionsRequestBytes)));
          else json(res, 405, { error: 'Method not allowed' });
        } catch (error) {
          const failure = pageFailure(error);
          json(res, failure.status, failure.value);
        }
      } else frontend.middlewares(req, res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const origin = `http://127.0.0.1:${address.port}`;
    // No pf here: neither the host default chain nor a lane step names a model. The fixture origin is the one loopback gateway allowed.
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    // A host's folder is the user's home: Claude Code's own file is among the project layers it looks at.
    connections = createModelConnections({ state: root, cwd: root, localFixtureOrigin: origin, minimumHarnessVersions,
      ready: createHarnesses({ workspace, state: root }).ready, modelReferences: async (_provider, modelIds) => new Map(modelIds.map(id => [id, []] as const)) });
    await run({ origin, root, piDir, claudeDir, gateway: `${origin}/gateway`, gatewayRequests,
      setGateway: next => { gateway = next; } });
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

const posted = (page: Page, path = route) => page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST');
const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });

/** A Harness's tab (dev.31 SETLAYOUT): 安装与登录 (授权状态 with the connections), 模型 (模型列表管理), 默认值. */
const modelRow = (group: Locator, name: string) => group.getByRole('group', { name, exact: true });
const harnessTab = (page: Page, name: '安装与登录' | '模型' | '默认值') => page.getByRole('tab', { name, exact: true }).click();

test('third-party connections: Pi speaks three protocols, Claude Code one gateway, written natively without returning credentials', async ({ page }) => {
  await withFixture(async ({ origin, piDir, claudeDir, gateway, gatewayRequests, setGateway }) => {
    const piKey = 'fixture-pi-browser-secret';
    const newPiKey = 'fixture-pi-browser-secret-2';
    const claudeKey = 'fixture-claude-browser-secret';
    const piName = '团队 Pi 网关';
    const claudeName = '团队 Claude 网关';
    const piConfigPath = join(piDir, 'models.json');
    const claudeConfigPath = join(claudeDir, 'settings.json');
    await page.goto(origin);
    const list = page.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true });
    const pi = list.getByRole('button', { name: 'Pi', exact: true });
    const claude = list.getByRole('button', { name: 'Claude Code', exact: true });
    const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
    const models = page.getByRole('region', { name: '模型列表管理', exact: true });
    const add = auth.getByRole('button', { name: '添加连接', exact: true });
    // Adding is a blank form opened in place under the list: no dialog over the settings.
    const form = auth.getByRole('group', { name: '添加连接', exact: true });
    const protocol = form.getByRole('combobox', { name: '接口协议', exact: true });
    await expect(pi).toHaveAttribute('aria-current', 'page');
    await add.click();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    // A third-party gateway only: a preset provider's key is 「＋ 添加 API Key」 (S9).
    await expect(form.getByRole('tab')).toHaveCount(0);
    await expect(protocol).toHaveValue('openai-completions');
    await expect(protocol.getByRole('option')).toHaveText(['OpenAI 兼容（Chat Completions）', 'OpenAI Responses', 'Anthropic Messages']);
    await form.getByLabel('显示名称').fill(piName);
    // Every protocol serves every permission: the form adds no note when another one is picked.
    await protocol.selectOption('openai-responses');
    await expect(protocol).toHaveValue('openai-responses');
    await expect(form.getByRole('note')).toHaveCount(0);
    await form.getByLabel('接口地址').fill(`${gateway}/v1`);
    await expect(form.getByText('HTTP 会以明文传输 API Key 和会话内容。', { exact: false })).toBeVisible();
    await form.getByLabel('API Key', { exact: true }).fill(piKey);
    // The form names the gateway only; its models are picked once it is saved.
    await expect(form.getByRole('group', { name: '选择模型', exact: true })).toHaveCount(0);
    const saved = posted(page);
    const probed = posted(page, probeRoute);
    await form.getByRole('button', { name: '添加', exact: true }).click();
    const receipt = await saved;
    expect(receipt.status()).toBe(200);
    expect(receipt.request().postDataJSON()).toEqual({ action: 'add', harness: 'pi', name: piName, protocol: 'openai-responses', address: `${gateway}/v1`,
      apiKey: piKey, models: [] });
    expect(await receipt.text()).not.toContain(piKey);
    await expect(form).toHaveCount(0);

    // It shows the new connection on 模型, its picker open with the gateway's list, read by the host with the saved key.
    await expect(page.getByRole('tab', { name: '模型', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('group', { name: '连接', exact: true }).getByRole('radio', { name: piName, exact: true })).toBeChecked();
    const group = models.getByRole('region', { name: `已配置连接 · ${piName}` });
    const picker = group.getByRole('group', { name: `${piName} · 选择模型` });
    const probeReceipt = await probed;
    expect(probeReceipt.request().postDataJSON()).toEqual({ id: expect.any(String), version: expect.any(String) });
    expect(gatewayRequests.at(-1)).toMatchObject({ path: '/gateway/v1/models', authorization: `Bearer ${piKey}` });
    await expect(picker.getByRole('checkbox')).toHaveCount(3);
    await expect(picker.getByRole('checkbox', { checked: true })).toHaveCount(0);
    for (const id of ['fixture-coder', 'fixture-chat']) {
      const picked = posted(page);
      await picker.getByRole('checkbox', { name: id }).check();
      expect((await picked).status()).toBe(200);
      await expect(modelRow(group, id)).toBeVisible();
    }
    // A row says what is known of the model.
    await expect(modelRow(group, 'fixture-chat').locator('small')).toHaveText('128K · 图片');
    const piProvider = () => readFile(piConfigPath, 'utf8').then(text => Object.values(JSON.parse(text).providers)[0] as Record<string, unknown>);
    expect(await piProvider()).toMatchObject({ api: 'openai-responses', baseUrl: `${gateway}/v1`, apiKey: piKey,
      models: [{ id: 'fixture-coder', contextWindow: 64000, input: ['text'] }, { id: 'fixture-chat', contextWindow: 128000, input: ['text', 'image'] }] });
    await group.getByRole('button', { name: '完成', exact: true }).click();
    await expect(picker).toHaveCount(0);
    await harnessTab(page, '安装与登录');
    const card = auth.getByRole('region', { name: `连接 ${piName}` });
    const editor = card.getByRole('group', { name: `编辑连接 ${piName}` });
    // Claude Code's gateway alone is said to be one, and marked while in use.
    await expect(card).not.toContainText('API 网关');
    await expect(card.locator('.pf-account-name')).toHaveCount(0);
    await expect(card).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    // A row; its name opens its fields under it.
    await expect(editor).toHaveCount(0);
    await card.getByRole('button', { name: piName }).first().click();
    await expect(editor.getByRole('combobox', { name: '接口协议' })).toHaveValue('openai-responses');
    await expect(editor.getByRole('note')).toHaveCount(0);
    await expect(editor.getByLabel('API Key', { exact: true })).toHaveAttribute('placeholder', '已配置');
    // 测试连接 asks the gateway in the connection's protocol with the saved key.
    await card.getByRole('button', { name: '测试连接' }).click();
    await expect(card.getByText('最近测试：', { exact: false })).toBeVisible();
    expect(gatewayRequests.at(-1)).toMatchObject({ path: '/gateway/v1/models', authorization: `Bearer ${piKey}` });

    // The connection's address, protocol and key save as one group; a new address needs the key again.
    await editor.getByRole('combobox', { name: '接口协议' }).selectOption('anthropic-messages');
    await editor.getByLabel('接口地址').fill(gateway);
    await editor.getByLabel('接口地址').press('Enter');
    await expect(editor.getByRole('alert')).toHaveText('更换接口地址时请重新输入 API Key。');
    await editor.getByLabel('API Key', { exact: true }).fill(newPiKey);
    const edited = posted(page);
    await editor.getByLabel('API Key', { exact: true }).press('Enter');
    expect((await edited).request().postDataJSON()).toEqual({ action: 'edit', id: expect.any(String), version: expect.any(String),
      name: piName, protocol: 'anthropic-messages', address: gateway, apiKey: newPiKey });
    await expect(editor.getByRole('status', { name: '已保存' })).toBeVisible();
    await expect(editor.getByLabel('API Key', { exact: true })).toHaveValue('');
    expect(await piProvider()).toMatchObject({ api: 'anthropic-messages', baseUrl: gateway, apiKey: newPiKey });
    await card.getByRole('button', { name: '测试连接' }).click();
    await expect(card.getByText('最近测试：', { exact: false })).toBeVisible();
    expect(gatewayRequests.at(-1)).toMatchObject({ apiKey: newPiKey, anthropicVersion: '2023-06-01' });
    expect(gatewayRequests.at(-1)!.path).toMatch(/^\/gateway\/v1\/models/);
    // A refusal says why, under the connection.
    setGateway({ status: 401 });
    await card.getByRole('button', { name: '测试连接' }).click();
    await expect(card.getByRole('alert')).toContainText('HTTP 401');
    setGateway({});
    // × asks before it deletes.
    await card.getByRole('button', { name: `删除连接 ${piName}`, exact: true }).click();
    await page.getByRole('dialog', { name: `删除连接 ${piName}？` }).getByRole('button', { name: '取消', exact: true }).click();

    // Claude Code has its one gateway: no tabs, no protocol choice, no model list.
    await claude.click();
    await add.click();
    const claudeForm = auth.getByRole('group', { name: '添加 Claude Code 网关', exact: true });
    await expect(claudeForm.getByRole('tab')).toHaveCount(0);
    await expect(claudeForm.getByRole('combobox', { name: '接口协议' })).toHaveCount(0);
    await expect(claudeForm.getByRole('group', { name: '选择模型' })).toHaveCount(0);
    await claudeForm.getByLabel('显示名称').fill(claudeName);
    await claudeForm.getByLabel('接口地址').fill(gateway);
    await claudeForm.getByLabel('API Key', { exact: true }).fill(claudeKey);
    await claudeForm.getByLabel('API Key', { exact: true }).press('Enter');
    await expect(claudeForm).toHaveCount(0);
    const claudeCard = auth.getByRole('region', { name: `连接 ${claudeName}` });
    await expect(claudeCard).toBeVisible();
    await expect(claudeCard.getByRole('combobox', { name: '接口协议' })).toHaveCount(0);
    await expect(add).toHaveCount(0);
    await harnessTab(page, '模型');
    await expect(models.getByText('主机未返回 Claude Code 原生模型目录。')).toBeVisible();
    await harnessTab(page, '安装与登录');
    expect(JSON.parse(await readFile(claudeConfigPath, 'utf8')).env).toEqual({ ANTHROPIC_AUTH_TOKEN: claudeKey, ANTHROPIC_BASE_URL: gateway });
    await claudeCard.getByRole('button', { name: '测试连接' }).click();
    await expect(claudeCard.getByText('最近测试：', { exact: false })).toBeVisible();
    expect(gatewayRequests.at(-1)).toMatchObject({ authorization: `Bearer ${claudeKey}`, anthropicVersion: '2023-06-01' });

    const reply = await page.request.get(`${origin}${route}`);
    expect(reply.ok()).toBe(true);
    const body = await reply.text();
    for (const key of [piKey, newPiKey, claudeKey]) expect(body).not.toContain(key);
    expect(JSON.parse(body).connections).toEqual([
      expect.objectContaining({ name: piName, harness: 'pi', protocol: 'anthropic-messages' }),
      expect.objectContaining({ name: claudeName, harness: 'claude', protocol: 'anthropic-messages' }),
    ]);
    await pi.click();
    await expect(auth.getByRole('region', { name: `连接 ${claudeName}` })).toHaveCount(0);
    await expect(card).toBeVisible();
  });
});

test('Pi add forms, discard by Esc or leaving, preset key, picking a saved connection\'s models, parameters and the enable switch', async ({ page }) => {
  await withFixture(async ({ origin, root, piDir, gateway, setGateway }) => {
    const dialog = settingsDialog(page);
    const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
    const models = page.getByRole('region', { name: '模型列表管理', exact: true });
    const add = auth.getByRole('button', { name: '添加连接', exact: true });
    const form = auth.getByRole('group', { name: '添加连接', exact: true });
    const addKey = auth.getByRole('button', { name: '添加 API Key', exact: true });
    const keyForm = auth.getByRole('group', { name: '添加 API Key', exact: true });
    const modelsPath = join(piDir, 'models.json');
    const authPath = join(piDir, 'auth.json');
    await page.goto(origin);

    // Esc drops the form (not the settings); the focus leaving it keeps it, until 取消.
    await add.click();
    await form.getByLabel('显示名称').fill('草稿网关');
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(add).toBeFocused();
    await add.click();
    await expect(form.getByLabel('显示名称')).toHaveValue('');
    await form.getByLabel('接口地址').fill('https://draft.example.invalid/v1');
    await dialog.getByRole('heading', { name: 'Pi', exact: false, level: 2 }).click();
    await dialog.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(form.getByLabel('接口地址')).toHaveValue('https://draft.example.invalid/v1');
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await expect(form).toHaveCount(0);
    // 「添加 API Key」 sits beside 「添加连接」 under the list.
    expect(Math.abs((await addKey.boundingBox())!.y - (await add.boundingBox())!.y)).toBeLessThan(1);
    await addKey.click();
    await expect(keyForm.getByLabel('显示名称')).toHaveCount(0);
    await keyForm.getByRole('combobox', { name: '预设服务商' }).selectOption('openai');
    await keyForm.getByLabel('API Key', { exact: true }).fill('fixture-discarded-key');
    await keyForm.getByRole('button', { name: '取消', exact: true }).click();
    await expect(keyForm).toHaveCount(0);
    expect(existsSync(authPath)).toBe(false);

    // A preset provider key goes to Pi's auth.json and never comes back; a new value and Enter replace it in place.
    const providerKey = 'fixture-provider-browser-secret';
    await addKey.click();
    await keyForm.getByLabel('API Key', { exact: true }).press('Enter');
    await expect(keyForm.getByRole('alert')).toHaveText('请选择预设服务商。');
    await keyForm.getByRole('combobox', { name: '预设服务商' }).selectOption('deepseek');
    await keyForm.getByLabel('API Key', { exact: true }).fill(providerKey);
    const keySaved = posted(page);
    await keyForm.getByLabel('API Key', { exact: true }).press('Enter');
    const keyReceipt = await keySaved;
    expect(keyReceipt.request().postDataJSON()).toEqual({ action: 'set-provider-key', provider: 'deepseek', apiKey: providerKey });
    expect(await keyReceipt.text()).not.toContain(providerKey);
    await expect(keyForm).toHaveCount(0);
    expect(JSON.parse(await readFile(authPath, 'utf8'))).toEqual({ deepseek: { type: 'api_key', key: providerKey } });
    const stored = auth.getByLabel('DeepSeek API Key', { exact: true });
    await expect(stored).toHaveAttribute('placeholder', '已配置');
    expect(await (await page.request.get(`${origin}/api/settings`)).text()).not.toContain(providerKey);
    await stored.fill('fixture-provider-browser-secret-2');
    await stored.press('Enter');
    await expect(stored).toHaveValue('');
    expect(JSON.parse(await readFile(authPath, 'utf8'))).toEqual({ deepseek: { type: 'api_key', key: 'fixture-provider-browser-secret-2' } });

    // A gateway without a list: the reason, and the model ID by hand.
    setGateway({ status: 404 });
    await add.click();
    await form.getByLabel('显示名称').fill('团队网关');
    await form.getByLabel('接口地址').fill(`${gateway}/v1`);
    await form.getByLabel('API Key', { exact: true }).fill('fixture-pi-browser-secret');
    await form.getByLabel('显示名称').press('Enter');
    const group = models.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
    const picker = group.getByRole('group', { name: '团队网关 · 选择模型' });
    await expect(picker.getByRole('alert')).toContainText('HTTP 404');
    const byHand = posted(page);
    await picker.getByLabel('手动输入模型 ID').fill('fixture-chat');
    await picker.getByLabel('手动输入模型 ID').press('Enter');
    expect((await byHand).request().postDataJSON()).toMatchObject({ action: 'set-models', add: [{ id: 'fixture-chat' }] });
    const [id] = Object.keys(JSON.parse(await readFile(modelsPath, 'utf8')).providers);
    await group.getByRole('button', { name: '完成', exact: true }).click();

    // 「选择模型」 on the saved connection: the gateway's list with the saved key; a check adds, an uncheck removes, at once.
    setGateway({});
    await group.getByRole('button', { name: '选择模型', exact: true }).click();
    await expect(picker.getByRole('checkbox')).toHaveCount(3);
    await expect(picker.getByRole('checkbox', { name: 'fixture-chat' })).toBeChecked();
    const picked = posted(page);
    await picker.getByRole('checkbox', { name: 'fixture-coder' }).check();
    expect((await picked).request().postDataJSON()).toEqual({ action: 'set-models', id, version: expect.any(String),
      add: [{ id: 'fixture-coder', contextTokens: 64000, imageInput: false }] });
    await expect(modelRow(group, 'fixture-coder')).toBeVisible();
    await expect(modelRow(group, 'fixture-chat')).toBeVisible();
    const dropped = posted(page);
    await picker.getByRole('checkbox', { name: 'fixture-chat' }).uncheck();
    expect((await dropped).request().postDataJSON()).toEqual({ action: 'set-models', id, version: expect.any(String), remove: ['fixture-chat'] });
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[id].models).toEqual([{ id: 'fixture-coder', contextWindow: 64000, input: ['text'] }]);

    // A model's name opens its values under it, prefilled from the list; each saves by itself.
    const row = modelRow(group, 'fixture-coder');
    await expect(row.getByLabel('上下文长度', { exact: true })).toHaveCount(0);
    await row.getByRole('button', { name: 'fixture-coder' }).click();
    const context = row.getByLabel('上下文长度', { exact: true });
    await expect(context).toHaveValue('64000');
    await context.fill('0');
    await context.press('Enter');
    await expect(row.getByRole('alert')).toHaveText('上下文长度须为正整数，或留空。');
    const sent: Record<string, unknown>[] = [];
    const save = async (change: () => Promise<void>) => {
      const answered = posted(page);
      await change();
      sent.push((await answered).request().postDataJSON());
    };
    await save(async () => { await context.fill('200000'); await context.press('Enter'); });
    await expect(context).toHaveValue('200000');
    await save(() => row.getByRole('group', { name: '图片', exact: true }).getByRole('radio', { name: '支持', exact: true }).check());
    const levels = row.getByRole('group', { name: '思考档位' });
    await expect(levels.getByRole('checkbox', { checked: true })).toHaveAccessibleName('默认');
    for (const level of ['低', '高', '极高']) {
      await expect(levels.getByRole('checkbox', { name: level, exact: true })).toBeEnabled();
      await save(() => levels.getByRole('checkbox', { name: level, exact: true }).check());
    }
    await save(async () => { await row.getByLabel('输入价格', { exact: true }).fill('0.6'); await row.getByLabel('输入价格', { exact: true }).press('Enter'); });
    const ref = { action: 'set-model-metadata', id, version: expect.any(String), modelId: 'fixture-coder' };
    expect(sent).toEqual([{ ...ref, contextTokens: 200000 }, { ...ref, imageInput: true }, { ...ref, efforts: ['low'] },
      { ...ref, efforts: ['low', 'high'] }, { ...ref, efforts: ['low', 'high', 'xhigh'] }, { ...ref, inputPrice: 0.6 }]);
    await expect(row.locator('.pf-fold-name small')).toHaveText('200K · 图片 · 思考 低/高/极高');
    await expect(levels.getByRole('checkbox', { name: '中', exact: true })).not.toBeChecked();
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[id].models).toEqual([expect.objectContaining({ id: 'fixture-coder', contextWindow: 200000,
      input: ['text', 'image'], reasoning: true, thinkingLevelMap: { off: null, minimal: null, medium: null, xhigh: 'xhigh' } })]);

    // The enable switch applies at once; disabling parks the model's parameters for re-enabling.
    const enabled = group.getByRole('switch', { name: '启用 fixture-coder' });
    const toggled = posted(page);
    await enabled.uncheck();
    expect((await toggled).request().postDataJSON()).toMatchObject({ action: 'set-model-enabled', modelId: 'fixture-coder', enabled: false });
    // Disabled, its values only read.
    await expect(enabled).not.toBeChecked();
    await expect(row.getByRole('textbox')).toHaveCount(0);
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[id].polyforgeConnection.disabledModels)
      .toEqual([expect.objectContaining({ id: 'fixture-coder', contextWindow: 200000 })]);
    await enabled.check();
    await expect(context).toHaveValue('200000');
    // The new-session default cannot be disabled or removed: the switch and the checkbox go back with the reason.
    await writeFile(join(root, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: id, id: 'fixture-coder' } } } }));
    await enabled.click();
    await expect(row.getByRole('alert')).toHaveText('此模型是新会话默认值，请先在「默认值」中改用其他模型。');
    await expect(enabled).toBeChecked();
    // S10: the refusal says where the model is used, with a way there; another refusal has none.
    const toDefaults = group.getByRole('button', { name: '去默认值 ›', exact: true }).first();
    await expect(toDefaults).toBeVisible();
    await expect(group.getByRole('button', { name: '去主机默认回退链 ›' })).toHaveCount(0);
    await picker.getByRole('checkbox', { name: 'fixture-coder' }).click();
    await expect(picker.getByRole('alert')).toContainText('是新会话默认值，请先在「默认值」中改用其他模型。');
    await expect(picker.getByRole('checkbox', { name: 'fixture-coder' })).toBeChecked();
    await expect(group.getByRole('button', { name: '去默认值 ›', exact: true })).toHaveCount(2);
    await dialog.locator('.pf-settings-content').evaluate(content => content.scrollTo(0, 0));
    await toDefaults.click();
    await expect(page.getByRole('region', { name: '默认值', exact: true })).toBeInViewport();

    // 入门's steps left are drawn on 使用偏好 itself: no guide dialog, and its steps go to the settings pages.
    const nav = dialog.getByRole('navigation', { name: '设置分类' });
    await goToSettings(page, '使用偏好');
    const steps = dialog.getByRole('region', { name: '入门', exact: true });
    await expect(steps.locator('.pf-set-row-label > :first-child')).toHaveText(['连接账号或 API', '打开第一个会话']);
    await expect(steps.getByRole('button', { name: '新建会话' })).toBeDisabled();
    await steps.getByRole('button', { name: '管理连接' }).click();
    await expect(page.getByRole('dialog', { name: '首次使用' })).toHaveCount(0);
    await expect(nav.locator('[aria-current="page"]')).toHaveAttribute('data-settings-page', 'models');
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
    const dialog = settingsDialog(page);
    const group = page.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
    const row = modelRow(group, 'deep-chat');
    const levels = row.getByRole('group', { name: '思考档位' });
    const level = (name: string) => levels.getByRole('checkbox', { name, exact: true });
    await page.goto(origin);
    await harnessTab(page, '模型');
    await row.getByRole('button', { name: 'deep-chat' }).click();
    await expect(level('默认')).not.toBeChecked();
    await expect(level('极高')).toBeChecked();
    await expect(level('关闭')).not.toBeChecked();

    const saved = posted(page);
    await level('默认').check();
    expect((await saved).request().postDataJSON()).toEqual({ action: 'set-model-metadata', id: provider, version: expect.any(String),
      modelId: 'deep-chat', efforts: null });
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers[provider].models).toEqual([{ id: 'deep-chat' }]);
    await expect(levels.getByRole('checkbox', { checked: true })).toHaveAccessibleName('默认');

    // Unchecking it starts an explicit list: none checked writes reasoning false.
    await expect(level('默认')).toBeEnabled();
    const none = posted(page);
    await level('默认').uncheck();
    expect((await none).request().postDataJSON()).toMatchObject({ efforts: [] });
    await expect(levels.getByRole('checkbox', { checked: true })).toHaveCount(0);
  });
});

// A saved connection can be deleted, after a confirmation: the host takes it out of Pi's models.json.
test('a saved connection is deleted after a confirmation, and leaves Pi\'s models.json', async ({ page }) => {
  await withFixture(async ({ origin, piDir }) => {
    const provider = 'polyforge-22222222-2222-4222-8222-222222222222';
    const address = 'https://gateway.example.invalid/v1';
    const modelsPath = join(piDir, 'models.json');
    await mkdir(piDir, { recursive: true, mode: 0o700 });
    await writeFile(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: address, api: 'openai-completions',
      apiKey: 'fixture-pi-browser-secret', models: [{ id: 'team-chat' }],
      polyforgeConnection: { name: '旧网关', address, modelIds: ['team-chat'] } } } }), { mode: 0o600 });
    const dialog = settingsDialog(page);
    const card = page.getByRole('region', { name: '连接 旧网关', exact: true });
    await page.goto(origin);
    await card.getByRole('button', { name: '删除连接 旧网关', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除连接 旧网关？' });
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: '删除连接 旧网关', exact: true }).click();
    const removed = posted(page);
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    expect((await removed).request().postDataJSON()).toEqual({ action: 'remove', id: provider, version: expect.any(String) });
    await expect(card).toHaveCount(0);
    expect(JSON.parse(await readFile(modelsPath, 'utf8')).providers?.[provider]).toBeUndefined();
  });
});

test('a connection delete closed while it runs and refused after its card left says why in a toast (owner 12-03)', async ({ page }) => {
  await withFixture(async ({ origin, piDir }) => {
    const provider = 'polyforge-33333333-3333-4333-8333-333333333333';
    const address = 'https://gateway.example.invalid/v1';
    await mkdir(piDir, { recursive: true, mode: 0o700 });
    await writeFile(join(piDir, 'models.json'), JSON.stringify({ providers: { [provider]: { baseUrl: address, api: 'openai-completions',
      apiKey: 'fixture-pi-browser-secret', models: [{ id: 'team-chat' }],
      polyforgeConnection: { name: '在用网关', address, modelIds: ['team-chat'] } } } }), { mode: 0o600 });
    // The host refuses the delete (a model in use), after the test lets it answer.
    const gate = Promise.withResolvers<void>();
    await page.route(url => url.pathname === route, async request => {
      if (request.request().method() !== 'POST' || request.request().postDataJSON()?.action !== 'remove') return request.fallback();
      await gate.promise;
      await request.fulfill({ status: 409, json: { error: '新会话默认值仍在用 team-chat，请先改掉。' } });
    });
    const card = page.getByRole('region', { name: '连接 在用网关', exact: true });
    await page.goto(origin);
    await card.getByRole('button', { name: '删除连接 在用网关', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除连接 在用网关？' });
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
    await confirm.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    // The owner moves to Claude Code: Pi's card leaves the page before the refusal comes.
    await pickSettings(page, 'Harness', 'Claude Code');
    await expect(card).toHaveCount(0);
    gate.resolve();
    await expect(page.getByRole('alert').filter({ hasText: '删除连接 在用网关 出错' }))
      .toHaveText('删除连接 在用网关 出错：新会话默认值仍在用 team-chat，请先改掉。');
  });
});

test('a delete the host refuses while its confirmation is open: the reason stays in it, with the way to where the model is used', async ({ page }) => {
  await withFixture(async ({ origin, piDir }) => {
    const provider = 'polyforge-44444444-4444-4444-8444-444444444444';
    const address = 'https://gateway.example.invalid/v1';
    await mkdir(piDir, { recursive: true, mode: 0o700 });
    await writeFile(join(piDir, 'models.json'), JSON.stringify({ providers: { [provider]: { baseUrl: address, api: 'openai-completions',
      apiKey: 'fixture-pi-browser-secret', models: [{ id: 'team-chat' }],
      polyforgeConnection: { name: '在用网关', address, modelIds: ['team-chat'] } } } }), { mode: 0o600 });
    // The host's sentence for a model the host default chain still names (model-connections.ts refuseReferencedModel).
    const refusal = '模型「team-chat」仍被引用：主机默认回退链、Workflow develop · 步骤 review。请先改用其他模型。';
    await page.route(url => url.pathname === route, async request => {
      if (request.request().method() !== 'POST' || request.request().postDataJSON()?.action !== 'remove') return request.fallback();
      await request.fulfill({ status: 409, json: { error: refusal } });
    });
    const card = page.getByRole('region', { name: '连接 在用网关', exact: true });
    await page.goto(origin);
    await card.getByRole('button', { name: '删除连接 在用网关', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除连接 在用网关？' });
    await expect(confirm.getByRole('listitem')).toHaveText(['连接和它的模型都会删除。', '仍被默认值、主机默认回退链或步骤使用时会被拒绝。']);
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    await expect(confirm.getByRole('alert')).toHaveText(refusal);
    await expect(confirm.getByRole('button', { name: '去默认值 ›' })).toHaveCount(0);
    // Not on the row under the confirmation.
    await expect(card.locator(':scope > .pf-set-block [role="alert"]')).toHaveCount(0);
    // Harness › 默认值 holds the host default chain.
    await confirm.getByRole('button', { name: '去主机默认回退链 ›', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(settingsDialog(page).getByRole('region', { name: '主机默认回退链', exact: true })).toBeVisible();
    await expect(card).toBeHidden();
  });
});

test('a connection another page changed is refused once, then the next save goes; one saved offline stays editable', async ({ page }) => {
  await withFixture(async ({ origin, gateway }) => {
    const write = async (data: Record<string, unknown>) =>
      expect((await page.request.post(origin + route, { headers: { origin }, data })).ok()).toBe(true);
    const stored = async () => (await (await page.request.get(origin + route)).json()).connections[0] as Record<string, string>;
    await write({ action: 'add', harness: 'pi', name: '甲', protocol: 'openai-completions', address: `${gateway}/v1`, apiKey: 'fixture-pi-browser-secret' });
    await page.goto(origin);
    const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
    await auth.getByRole('button', { name: /^甲/ }).click();
    const name = auth.getByLabel('显示名称').first();
    const { id, version, address } = await stored();
    await write({ action: 'edit', id, version, name: '乙', protocol: 'openai-responses', address });

    // Offline: the connection stays editable, as its list is not read again.
    const offline = (url: URL) => url.pathname === route;
    await page.route(offline, request => request.abort('connectionrefused'));
    await name.fill('丙');
    await name.press('Enter');
    await expect(auth.getByRole('alert')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(auth.getByRole('button', { name: '添加连接', exact: true })).toBeEnabled();
    await expect(name).toHaveValue('丙');
    await page.unroute(offline);

    await name.press('Enter');
    await expect(auth.getByRole('alert')).toHaveText('连接配置已变更，请刷新后重试。');
    // The page reads the other page's name by itself; the draft stays, and the next save goes.
    await expect(auth.getByRole('button', { name: /^乙/ })).toBeVisible();
    await expect(name).toHaveValue('丙');
    await name.press('Enter');
    await expect(auth.getByRole('button', { name: /^丙/ })).toBeVisible();
    await expect(auth.getByRole('alert')).toHaveCount(0);
    // Only the typed field goes over the other page's change.
    expect(await stored()).toMatchObject({ name: '丙', protocol: 'openai-responses', address });
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a new Pi connection\'s models are picked in its form, the key sent once; a model\'s parameters save as one group', async ({ page }) => {
    await withFixture(async ({ origin, piDir, gateway, gatewayRequests }) => {
      const piKey = 'fixture-pi-browser-secret';
      const piConfigPath = join(piDir, 'models.json');
      await page.goto(origin);
      await page.getByRole('navigation', { name: 'Harness 列表', exact: true }).getByRole('button', { name: 'Pi', exact: true }).click();
      const auth = page.getByRole('region', { name: '授权状态（登录）', exact: true });
      const form = auth.getByRole('group', { name: '添加连接', exact: true });
      const picker = form.getByRole('group', { name: '选择模型', exact: true });
      const add = auth.getByRole('button', { name: '添加连接', exact: true });
      await add.click();
      await form.getByLabel('显示名称').fill('团队网关');
      await form.getByLabel('接口地址').fill(`${gateway}/v1`);
      await expect(picker.getByRole('button', { name: '读取模型列表' })).toBeDisabled();
      await form.getByLabel('API Key', { exact: true }).fill(piKey);
      // The host reads the gateway's list with the typed key; its metadata prefills the picked models.
      const probed = posted(page, probeRoute);
      await picker.getByRole('button', { name: '读取模型列表' }).click();
      const probeReceipt = await probed;
      expect(await probeReceipt.text()).not.toContain(piKey);
      expect(gatewayRequests.at(-1)).toMatchObject({ path: '/gateway/v1/models', authorization: `Bearer ${piKey}` });
      await expect(picker.getByRole('checkbox')).toHaveCount(3);
      await expect(picker.getByText('共 3 个', { exact: false })).toBeVisible();
      await expect(picker.getByRole('listitem').filter({ hasText: 'fixture-chat' })).toContainText('上下文 128K');
      await expect(picker.getByRole('listitem').filter({ hasText: 'fixture-chat' })).toContainText('图片');
      await expect(picker.getByRole('checkbox', { checked: true })).toHaveCount(0);
      await picker.getByLabel('搜索模型').fill('CODER');
      await expect(picker.getByRole('checkbox')).toHaveCount(1);
      // Enter in the search stays there: nothing is saved.
      await picker.getByLabel('搜索模型').press('Enter');
      await picker.getByRole('checkbox', { name: 'fixture-coder' }).check();
      await picker.getByLabel('搜索模型').fill('');
      await picker.getByRole('checkbox', { name: 'fixture-chat' }).check();
      await expect(picker.getByText('已选 2', { exact: false })).toBeVisible();

      // The add sends the host's handle for the key the probe sent, not the key again.
      const saved = posted(page);
      await form.getByLabel('显示名称').press('Enter');
      const receipt = await saved;
      expect(receipt.status()).toBe(200);
      const sent = receipt.request().postDataJSON();
      expect(sent).toEqual({ action: 'add', harness: 'pi', name: '团队网关', protocol: 'openai-completions', address: `${gateway}/v1`,
        keyRef: expect.any(String), models: [{ id: 'fixture-coder', contextTokens: 64000, imageInput: false },
          { id: 'fixture-chat', contextTokens: 128000, imageInput: true }] });
      expect(JSON.stringify(sent)).not.toContain(piKey);
      expect(await receipt.text()).not.toContain(piKey);
      await expect(form).toHaveCount(0);
      await expect(add).toBeFocused();
      // Model parameters: prefilled from the list, saved as one group with Enter.
      const group = page.getByRole('region', { name: '已配置连接 · 团队网关', exact: true });
      const [id] = Object.keys(JSON.parse(await readFile(piConfigPath, 'utf8')).providers);
      await group.locator('summary').filter({ hasText: 'fixture-coder' }).click();
      const parameters = group.getByRole('group', { name: 'fixture-coder · 模型参数' });
      const context = parameters.getByLabel('上下文长度（tokens）');
      await expect(context).toHaveValue('64000');
      await context.fill('0');
      await context.press('Enter');
      await expect(parameters.getByRole('alert')).toHaveText('上下文长度须为正整数，或留空。');
      await context.fill('200000');
      await parameters.getByRole('combobox', { name: '图片输入' }).selectOption('true');
      for (const level of ['低', '高', '极高']) await parameters.getByRole('checkbox', { name: level, exact: true }).check();
      const metadataSaved = posted(page);
      await parameters.getByRole('checkbox', { name: '极高', exact: true }).press('Enter');
      expect((await metadataSaved).request().postDataJSON()).toEqual({ action: 'set-model-metadata', id, version: expect.any(String),
        modelId: 'fixture-coder', contextTokens: 200000, imageInput: true, efforts: ['low', 'high', 'xhigh'] });
      await expect(group.locator('summary').filter({ hasText: 'fixture-coder' }).getByText('思考 低–极高', { exact: true })).toBeVisible();
      await expect(context).toHaveValue('200000');
      await expect(parameters.getByRole('checkbox', { name: '中', exact: true })).not.toBeChecked();
      expect(JSON.parse(await readFile(piConfigPath, 'utf8')).providers[id].models[0]).toEqual({ id: 'fixture-coder', contextWindow: 200000,
        input: ['text', 'image'], reasoning: true, thinkingLevelMap: { off: null, minimal: null, medium: null, xhigh: 'xhigh' } });
    });
  });
});
