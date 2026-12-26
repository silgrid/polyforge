// The host's three update routes for the specs of the update card, answered from `host` as it is when each request comes.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { HostUpdateCandidate, HostUpdateProgress } from '@polyforge/contract';

export type FakeHostUpdate = {
  candidate: HostUpdateCandidate | null;
  progress: HostUpdateProgress | null;
  /** The host is stopped: its requests fail. */
  down?: boolean;
  /** While set, a progress read gets no answer at all, as over a connection lost without a word. */
  silent?: boolean;
  /** What a click on 「更新」 is refused with; none starts the update. */
  refusal?: string;
  calls: string[];
};

export const candidate: HostUpdateCandidate = { version: '0.3.0-rc.6', channel: 'rc' };
export const progress = (status: HostUpdateProgress['status'], rest: Partial<HostUpdateProgress> = {}): HostUpdateProgress =>
  ({ status, op: { id: 'op_page', kind: 'upgrade', to: candidate.version }, events: [], ...rest });
export const at = (step: string) => progress('running', { events: [{ step, ev: 'step' }] });
export const interrupted = () => progress('failed', { interrupted: true, reason: '更新中断，请用电脑到主机管理续跑。',
  events: [{ step: 'migrate', ev: 'step' }] });

export async function fakeHostUpdate(page: Page, state: Partial<FakeHostUpdate> = {}): Promise<FakeHostUpdate> {
  const host: FakeHostUpdate = { candidate: null, progress: null, calls: [], ...state };
  await page.route(/\/api\/host\/update(?:\/candidate)?$/, route => {
    const request = route.request();
    const call = `${request.method()} ${new URL(request.url()).pathname}`;
    host.calls.push(call);
    if (host.down) return route.abort('connectionrefused');
    if (call === 'GET /api/host/update/candidate') return route.fulfill({ json: host.candidate });
    if (call === 'GET /api/host/update' && host.silent) return;
    if (call === 'GET /api/host/update') return route.fulfill({ json: host.progress });
    if (host.refusal) return route.fulfill({ status: 409, json: { error: host.refusal } });
    host.progress = progress('running', { download: { received: 45, total: 100 } });
    return route.fulfill({ json: { ok: true } });
  });
  return host;
}

/** Signs the browser in and opens the host page. */
export async function openHostPage(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible({ timeout: 30_000 });
}

export const offer = (page: Page) => page.getByRole('region', { name: '主机有新版本' });
export const updating = (page: Page) => page.getByRole('region', { name: '主机更新' });
export const summary = (page: Page) => page.locator('.native-host-update-summary');

const outage = async (page: Page, offline: boolean) =>
  expect((await page.request.post('/__fixture/outage', { data: { offline } })).ok()).toBe(true);

/** From the offered version through one update to the page's one refresh, the host gone in between. */
export async function followUpdate(page: Page, host: FakeHostUpdate) {
  test.setTimeout(90_000);
  const slow = { timeout: 20_000 };
  let loads = 0;
  page.on('load', () => { loads++; });
  await expect(offer(page)).toBeVisible(slow);
  await expect(summary(page)).toHaveText('新版本：0.3.0-rc.6');
  await expect(offer(page).getByText('更新会重启主机服务', { exact: true })).toBeVisible();
  await expect(offer(page).getByText('若中断请用电脑恢复。', { exact: true })).toBeVisible();
  await offer(page).getByRole('button', { name: '更新', exact: true }).click();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.progress = at('stop');
  await expect(summary(page)).toHaveText('停止服务…', slow);
  await outage(page, true);
  host.down = true;
  const asked = host.calls.length;
  await expect.poll(() => host.calls.length, slow).toBeGreaterThan(asked + 1);
  await expect(summary(page)).toHaveText('停止服务…');
  host.candidate = null;
  host.progress = at('verify');
  host.down = false;
  await outage(page, false);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  expect(loads).toBe(0);
  const read = host.calls.length;
  host.progress = progress('committed');
  await expect.poll(() => loads, slow).toBe(1);
  await expect.poll(() => host.calls.slice(read), slow).toContain('GET /api/host/update/candidate');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(loads).toBe(1);
  expect(host.calls.filter(call => call.startsWith('POST'))).toEqual(['POST /api/host/update']);
}
