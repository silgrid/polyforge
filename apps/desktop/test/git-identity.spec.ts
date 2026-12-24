// carries: apps/desktop/src/renderer/settings/SettingsGitIdentity.tsx (the page), packages/ui/src/host/git-identity-client.ts, packages/ui/src/host/settings/SettingsGitHub.tsx, apps/desktop/src/renderer/settings/settings-git-identity.css, apps/desktop/src/renderer/SettingsView.tsx, packages/host/src/git-identity.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings, settingsTabs } from './settings-nav.ts';
import { createGitIdentity } from '@polyforge/host/station';
import { identityPages } from '../../station/src/faces/host.ts';
import { signedIn } from '../../station/test/faces/host-pages.ts';
import { HttpError } from '../../station/src/http.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 设置 › 主机 › Git 与 GitHub › 提交身份 against the real route (packages/host/src/git-identity.ts) and a real git, its HOME a temporary
// directory: nothing reads or writes the machine's own ~/.gitconfig.
const company = 'owner@gmicloud.example';
const noreply = '1234+owner@users.noreply.github.com';
const ownerSample = `[user]\n\tname = Owner Name\n\temail = ${noreply}\n`
  + '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n'
  + '[includeIf "hasconfig:remote.*.url:git@github.com:GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n';
let server: Server;
let origin: string;
let root: string;
let home: string;
let identity: ReturnType<typeof createGitIdentity>;

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const region = (page: Page) => settings(page).getByRole('region', { name: 'Git 与 GitHub 设置', exact: true });
/** 提交身份, the page's first section (this fixture serves no GitHub route: that section says it cannot read). */
const identitySection = (page: Page) => region(page).getByRole('region', { name: '提交身份', exact: true });

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** The committer email a real git resolves in a fresh repository whose origin is url. */
function resolvedEmail(url: string): string {
  const repo = mkdtempSync(join(root, 'repo-'));
  const env = { HOME: home, PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q', repo], { env });
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', url], { env });
  return /<([^>]*)>/.exec(execFileSync('git', ['-C', repo, 'var', 'GIT_COMMITTER_IDENT'], { env, encoding: 'utf8' }))![1];
}

/** Nothing on the page sticks out sideways or scrolls sideways at the smallest window the settings spec checks. */
async function expectFits(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    return {
      content: content.scrollWidth - content.clientWidth,
      sticking: [...content.querySelectorAll('*')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`),
    };
  });
  expect(fit).toEqual({ content: 0, sticking: [] });
  await page.setViewportSize({ width: 1440, height: 980 });
}

async function openGitIdentity(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, 'Git 与 GitHub');
  await expect(region(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  const work = join(info.project.outputDir, 'git-identity-fixture');
  mkdirSync(work, { recursive: true });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = fixtureAssets();
  server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    if (url.pathname !== '/api/settings/git-identity') return fallback.call(server, request, response);
    const verify = () => {
      if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
    };
    try {
      verify();
      await signedIn(identityPages(identity))(request, response, url, { token: 'fixture', verify, origin: new URL(origin) });
    } catch (error) {
      json(response, { error: error instanceof Error ? error.message : 'Fixture failed.' }, error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `https://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  root = mkdtempSync(join(tmpdir(), 'pf-git-identity-page-'));
  home = join(root, 'home');
  mkdirSync(home);
  identity = createGitIdentity({ home, env: { PATH: process.env.PATH } });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test('the owner sample shows its hand-written includes read-only; rules are added, edited and removed in place', async ({ page }) => {
  writeFileSync(join(home, '.gitconfig'), ownerSample);
  writeFileSync(join(home, '.gitconfig-gmicloud'), `[user]\n\temail = ${company}\n`);
  await openGitIdentity(page);
  const view = region(page);
  // Two tabs: 提交身份 first, then the GitHub account and gh.
  await expect(settingsTabs(page)).toHaveText(['提交身份', 'GitHub']);
  await expect(view.getByRole('heading', { level: 3 })).toHaveText(['提交身份', '按仓库地址', '手工配置（只读）']);
  const defaults = view.getByRole('group', { name: '默认身份', exact: true });
  await expect(defaults.getByLabel('名字')).toHaveValue('Owner Name');
  await expect(defaults.getByLabel('邮箱')).toHaveValue(noreply);
  const manual = view.getByRole('region', { name: '手工配置（只读）' });
  const include = manual.getByRole('button', { name: /^~\/\.gitconfig-gmicloud/ });
  await expect(include).toContainText(`<${company}>`);
  await include.click();
  await expect(manual.locator('.pf-fold-body code')).toHaveText([
    '远程地址 https://github.com/GMISWE/**', '远程地址 git@github.com:GMISWE/**',
  ]);
  await expect(manual.getByRole('textbox')).toHaveCount(0);

  // add
  await view.getByRole('button', { name: '添加规则' }).click();
  const draft = view.getByRole('group', { name: '新规则', exact: true });
  await draft.getByLabel('仓库地址').fill('https://gitlab.example.com/team/');
  await draft.getByLabel('邮箱').fill('team@example.com');
  await draft.getByLabel('邮箱').press('Enter');
  // Its row says who; the name opens its fields under it.
  const row = view.getByRole('button', { name: /^gitlab\.example\.com\/team/ });
  const rule = view.getByRole('group', { name: '规则 gitlab.example.com/team', exact: true });
  await expect(row).toContainText('Owner Name · team@example.com');
  await expect(rule).toHaveCount(0);
  expect(readFileSync(join(home, '.gitconfig'), 'utf8').startsWith(ownerSample)).toBe(true);
  expect(resolvedEmail('git@gitlab.example.com:team/app.git')).toBe('team@example.com');
  expect(resolvedEmail('https://github.com/GMISWE/app')).toBe(company);
  await expectFits(page);

  // a pattern the owner wrote by hand is refused in place
  await view.getByRole('button', { name: '添加规则' }).click();
  await draft.getByLabel('仓库地址').fill('github.com/GMISWE');
  await draft.getByLabel('邮箱').fill('x@example.com');
  await draft.getByLabel('邮箱').press('Enter');
  await expect(draft).toContainText('已在手工配置里');
  await draft.getByLabel('邮箱').press('Escape');

  // edit
  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(rule.getByLabel('仓库地址')).toHaveValue('gitlab.example.com/team');
  await rule.getByLabel('邮箱').fill('team2@example.com');
  await rule.getByLabel('邮箱').press('Enter');
  await expect.poll(() => resolvedEmail('https://gitlab.example.com/team/app')).toBe('team2@example.com');

  // remove, after the confirmation
  await view.getByRole('button', { name: '删除规则 gitlab.example.com/team' }).click();
  const confirm = page.getByRole('dialog', { name: '删除规则 gitlab.example.com/team？' });
  await confirm.getByRole('button', { name: '删除规则', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toBe(ownerSample);
  // no word the page must not show
  await expect(view).not.toContainText(/工作站|客户端|宿主机|Cell/);
});

test('hand-written remote patterns each have a line at desktop and 390px', async ({ page }, info) => {
  test.setTimeout(60_000);
  writeFileSync(join(home, '.gitconfig'), ownerSample);
  writeFileSync(join(home, '.gitconfig-gmicloud'), `[user]\n\temail = ${company}\n`);
  await openGitIdentity(page);
  const manual = region(page).getByRole('region', { name: '手工配置（只读）' });
  const row = manual.locator('.pf-fold');
  await row.getByRole('button').click();
  const patterns = row.locator('code').filter({ hasText: /github\.com.*GMISWE/ });
  const layouts = [];
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await manual.screenshot({ path: info.outputPath(`git-${width}.png`) });
    layouts.push(await patterns.evaluateAll(nodes => nodes.map(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map(rect => rect.y)).size;
    })));
  }
  expect(layouts).toEqual([[1, 1], [1, 1]]);
  await expect(row).toContainText('~/.gitconfig-gmicloud');
  await expect(row).toContainText(company);
});

test('a host with no identity says commits fail until the default identity is saved', async ({ page }) => {
  await openGitIdentity(page);
  const view = identitySection(page);
  await expect(view.getByRole('alert')).toHaveText('还没有默认身份：工单里的提交和封存推送会失败。');
  const defaults = view.getByRole('group', { name: '默认身份', exact: true });
  await defaults.getByLabel('名字').fill('Station');
  await defaults.getByLabel('邮箱').fill('not-an-email');
  await defaults.getByLabel('邮箱').press('Enter');
  await expect(defaults).toContainText('请填写有效的邮箱');
  await defaults.getByLabel('邮箱').fill('station@example.com');
  await defaults.getByLabel('邮箱').press('Enter');
  await expect(view.getByRole('alert')).toHaveCount(0);
  expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toBe('[user]\n\tname = Station\n\temail = station@example.com\n');
});
