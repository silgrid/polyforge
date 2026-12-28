// A harness's accounts as a host keeps them, Claude Code's or Antigravity's, for the page's tests at a desktop's and a phone's size.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { AccountAction, AccountEntry, AccountGateway, AccountQuota, HarnessAccounts, HarnessQuota, QuotaInterval, SignInAction } from '@polyforge/contract';
import { at, label, now, ok } from './harness-quota-fixture.ts';
import { signIn } from './page-fixture.ts';
import { goToSettings, settingsDialog, settingsNav } from './settings-nav.ts';

type Row = { id: string; name: string; state: AccountEntry['state']; organization?: string };
type Several = 'claude' | 'antigravity';
export const link = 'https://claude.ai/oauth/authorize?state=fixture';
export const used = (session: number, week: number): AccountQuota => ok([
  { type: 'limit', id: 'session', label: '5 小时', usedPercent: session, resetsAt: at(25, 12, 45) },
  { type: 'limit', id: 'week', label: '每周', usedPercent: week, resetsAt: at(28, 8) }]);
export const agyUsed = (gemini: number, others: number): AccountQuota => ok([
  { type: 'limit', id: 'gemini', label: 'Gemini Models 每周', usedPercent: gemini, resetsAt: at(28, 8) },
  { type: 'limit', id: 'others', label: 'Claude and GPT models 每周', usedPercent: others, resetsAt: at(25, 12, 45) }]);
export const main: Row = { id: 'default', name: '默认账号', state: 'signed-in' };
export const work: Row = { id: 'work', name: '工作账号', state: 'signed-in' };
export const connection = { id: 'claude-gateway', name: '团队网关', protocol: 'anthropic-messages', harness: 'claude', authentication: 'third-party',
  address: 'https://gateway.example.invalid', version: 'v1', hasApiKey: true, status: { label: '密钥已配置', tone: 'green' }, models: [] };

/** `gateway`: a saved one, or, `manual`, a sign-in written by hand. `ready`: whether it has its key. */
export async function serveAccounts(page: Page, { harness = 'claude', rows = [main], inUse = 'default', gateway, ready = true, quotas = {} }: {
  harness?: Several; rows?: Row[]; inUse?: string; gateway?: Pick<AccountGateway, 'name' | 'manual'>; ready?: boolean; quotas?: Record<string, AccountQuota>;
} = {}) {
  const host = { rows: rows.map(row => ({ ...row })), inUse, posts: [] as (AccountAction | SignInAction)[], quotaPosts: [] as unknown[], signingIn: undefined as string | undefined,
    refuse: undefined as string | undefined, interval: 60 as QuotaInterval, quotaReads: 0,
    /** The account just signed in to whose first query is still under way. */
    querying: undefined as string | undefined };
  const answer = (): HarnessAccounts => ({
    accounts: host.rows.map(({ id, name, state, organization }) => {
      const current = id === host.inUse, signedIn = state === 'signed-in';
      // Antigravity's only account can be signed out though it is in use; it says no word for how it is signed in.
      const leave = signedIn && (!current || harness === 'antigravity' && host.rows.length === 1);
      return { id, name, state, ...(harness === 'claude' && { detail: signedIn ? 'claude.ai' : 'none' }), ...(signedIn && organization && { organization }), ...(current && { inUse: true as const }), can: [
        ...(!current && signedIn ? ['enable' as const] : []), 'rename' as const, ...(leave ? ['sign-out' as const] : []),
        ...(!current && id !== 'default' ? ['remove' as const] : [])] };
    }),
    ...(gateway && { gateway: { id: 'gateway' as const, ...gateway, ...(host.inUse === 'gateway' && { inUse: true as const }),
      can: host.inUse !== 'gateway' && ready ? ['enable' as const] : [] } }),
  });
  const running = { id: 'login-1', state: 'running', message: `请打开 ${label[harness]} 官方链接，把授权码粘贴到这里。`, link, input: true };
  const act = (body: AccountAction | SignInAction) => {
    const row = host.rows.find(({ id }) => id === ('account' in body ? body.account : 'default'));
    switch (body.action) {
      case 'add': host.rows.push({ id: `new-${host.rows.length}`, name: body.name, state: 'signed-out' }); break;
      case 'rename': row!.name = body.name; break;
      case 'enable': host.inUse = body.account; break;
      case 'remove': host.rows = host.rows.filter(other => other !== row); break;
      case 'sign-out': row!.state = 'signed-out'; break;
      case 'start': host.signingIn = body.account ?? 'default'; return running;
      case 'cancel': host.signingIn = undefined; return { id: 'login-1', state: 'cancelled', message: `已取消 ${label[harness]} 登录。` };
      case 'input':
        Object.assign(host.rows.find(({ id }) => id === host.signingIn)!, { state: 'signed-in', ...(harness === 'claude' && { organization: '研发组' }) });
        return { id: 'login-1', state: 'done', message: `${label[harness]} 登录完成。` };
    }
    return answer();
  };
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.0.0' },
    claude: { state: 'ready', version: '2.1.355' }, ...(harness === 'antigravity' && { antigravity: { state: 'ready', version: '1.6.4' } }) } } })).ok()).toBe(true);
  await page.clock.setFixedTime(now);
  await page.route('**/api/settings/connections', route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON().action === 'remove') gateway = undefined;
    return route.fulfill({ json: { connections: gateway && !gateway.manual ? [
      { ...connection, name: gateway.name, ...(!ready && { hasApiKey: false, status: { label: '原生配置已变更', tone: 'amber' } }) }] : [] } });
  });
  await page.route(`**/api/settings/accounts/${harness}`, route => route.fulfill({ json: answer() }));
  await page.route(`**/api/settings/accounts/${harness}/sign-in?*`, route => route.fulfill({ json: running }));
  await page.route(`**/api/settings/accounts/${harness}/sign-in`, route => {
    const body = route.request().postDataJSON() as AccountAction | SignInAction;
    host.posts.push(body);
    return host.refuse ? route.fulfill({ status: 409, json: { error: host.refuse } }) : route.fulfill({ json: act(body) });
  });
  await page.route(`**/api/settings/accounts/${harness}/quota`, route => {
    if (route.request().method() === 'POST') host.quotaPosts.push(route.request().postDataJSON());
    else host.quotaReads++;
    const nextAt = host.querying ? at(25, 9, 59) : host.interval ? at(25, 10, 57) : undefined;
    const accounts = Object.fromEntries(Object.entries(quotas).filter(([id]) => id !== host.querying));
    return route.fulfill({ json: { supported: true, interval: host.interval, ...(nextAt && { nextAt }), accounts } satisfies HarnessQuota });
  });
  return host;
}

/** Accounts, gateway and 添加账号 in one card; the interval in one of its own under it, as far off as two settings cards are. */
export async function expectApart(auth: Locator, rows: string[]) {
  const page = auth.page();
  const card = (has: Locator) => auth.locator('.pf-set-card', { has }).last();
  const list = card(page.getByRole('button', { name: '添加账号', exact: true }));
  const interval = card(page.getByRole('group', { name: '自动刷新额度', exact: true }));
  for (const name of rows) await expect(list.getByRole('region', { name, exact: true })).toBeVisible();
  await expect(list.getByRole('group', { name: '自动刷新额度', exact: true })).toHaveCount(0);
  await expect(interval.getByRole('button', { name: /^刷新 .* 额度$/ })).toBeVisible();
  await expect(interval.getByRole('region')).toHaveCount(0);
  const look = (node: Locator) => node.evaluate(element => {
    const { borderTopWidth, borderTopColor, borderRadius, backgroundColor } = getComputedStyle(element);
    return { borderTopWidth, borderTopColor, borderRadius, backgroundColor };
  });
  expect(await look(interval)).toEqual(await look(list));
  expect(await look(list)).toMatchObject({ borderTopWidth: '1px', borderRadius: '12px' });
  expect(await look(auth.locator('> .pf-set-card')), 'no card around the two').toMatchObject({ borderTopWidth: '0px', backgroundColor: 'rgba(0, 0, 0, 0)' });
  const [upper, lower] = [(await list.boundingBox())!, (await interval.boundingBox())!];
  expect([lower.x, lower.width]).toEqual([upper.x, upper.width]);
  const gap = await auth.evaluate(node => parseFloat(getComputedStyle(node).marginBottom));
  expect(gap).toBeGreaterThanOrEqual(20);
  expect(Math.abs(lower.y - upper.y - upper.height - gap)).toBeLessThanOrEqual(1);
}

/** Only `name`'s row is painted, all of it, as the one in use, its 使用中 solid; without a name none is. */
export async function expectInUse(auth: Locator, name?: string) {
  await expect.poll(() => auth.getByRole('region').evaluateAll(rows => rows.flatMap(row => {
    const colour = (token: string) => {
      const probe = Object.assign(document.createElement('i'), { style: `color: var(${token})` });
      row.append(probe);
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    };
    const badge = row.querySelector('.pf-settings-badge[data-tone="blue"]');
    const solid = badge && getComputedStyle(badge).backgroundColor === colour('--blue') && getComputedStyle(badge).color === colour('--surface');
    // A phone's gateway lies in a padded block, painted with it.
    const { backgroundColor } = getComputedStyle(row.closest('.pf-set-block') ?? row);
    return backgroundColor === colour('--blue-bg') || solid ? [{ row: row.ariaLabel, painted: backgroundColor === colour('--blue-bg'), solid }] : [];
  }))).toEqual(name ? [{ row: name, painted: true, solid: true }] : []);
}

/** With a gateway a line saying so stands where 添加连接 does without; the gateway deleted, 添加连接 is back. */
export async function expectOneGateway(auth: Locator) {
  const page = auth.page();
  const only = auth.getByText('API 网关只支持一个，要换就改现有的，或先删掉它。', { exact: true });
  const add = auth.getByRole('button', { name: '添加连接', exact: true });
  await expect(only).toBeVisible({ timeout: 20_000 });
  await expect(add).toHaveCount(0);
  await auth.getByRole('button', { name: '删除连接 团队网关', exact: true }).click();
  await page.getByRole('dialog', { name: '删除连接 团队网关？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(add).toBeVisible({ timeout: 20_000 });
  await expect(only).toHaveCount(0);
}

/** Signs in to the host and opens 设置 › Harness › `harness`; answers with its 授权状态 card. */
export async function openAccounts(page: Page, phone = false, harness: Several = 'claude') {
  await signIn(page);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  if (phone) await settingsNav(page).getByRole('button', { name: 'Harness', exact: true }).click();
  else await goToSettings(page, 'Harness');
  await settingsDialog(page).getByRole('button', { name: label[harness], exact: true }).click();
  const auth = settingsDialog(page).getByRole('region', { name: '授权状态（登录）', exact: true });
  const row = (name: string) => auth.getByRole('region', { name, exact: true });
  return { auth, row, async menu(name: string, item: string) {
    await row(name).locator('summary').click();
    await row(name).getByRole('menuitem', { name: item, exact: true }).click();
  } };
}
