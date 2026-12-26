// A harness signed in with a quota, for the page's tests at a desktop's and a phone's size: what the host would answer.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { AccountEntry, AccountQuota, HarnessQuota, QuotaMeter } from '@polyforge/contract';

/** Moments the page writes as 「11:45」 and 「12-28 08:00」, the browser's clock at 10:00 on 2026-12-25. */
export const now = new Date(2026, 11, 25, 10, 0);
export const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();

export const label = { claude: 'Claude Code', antigravity: 'Antigravity' };
export const ok = (meters: QuotaMeter[], checkedAt = at(25, 9, 57)): AccountQuota => ({ status: 'ok', checkedAt, dataAt: checkedAt, meters });
/** The longest labels a harness really answers with. */
export const long: QuotaMeter[] = ['Gemini Models', 'Claude and GPT models'].flatMap((group, index) => [
  { type: 'limit' as const, id: `${index}-week`, label: `${group} 每周`, usedPercent: 100, resetsAt: at(28, 23, 59) },
  { type: 'limit' as const, id: `${index}-5h`, label: `${group} 5 小时`, ...(index ? {} : { usedPercent: 42, resetsAt: at(25, 12, 45) }) },
]);

/** Answers for `harness` as its host does; `quota` is what it keeps, `posts` what the page asked it. */
export async function serveQuota(page: Page, harness: 'claude' | 'antigravity', quota: HarnessQuota) {
  const host = { quota, signedIn: true, account: undefined as Partial<AccountEntry> | undefined, reads: 0, posts: [] as unknown[],
    post: undefined as ((body: Record<string, unknown>) => Promise<HarnessQuota>) | undefined };
  expect((await page.request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.0.0' },
    claude: { state: 'ready', version: '2.1.355' }, antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  await page.clock.setFixedTime(now);
  await page.route(`**/api/settings/accounts/${harness}`, route => route.fulfill({ json: { accounts: [
    { id: 'default', state: host.signedIn ? 'signed-in' : 'signed-out', ...(harness === 'claude' ? { detail: 'claude.ai' } : host.signedIn && { can: ['rename', 'sign-out'] }), ...host.account }] } }));
  await page.route(`**/api/settings/accounts/${harness}/quota`, async route => {
    if (route.request().method() === 'GET') { host.reads++; return route.fulfill({ json: host.quota }); }
    const body = route.request().postDataJSON();
    host.posts.push(body);
    try {
      if (host.post) host.quota = await host.post(body);
      await route.fulfill({ json: host.quota });
    } catch (error) { await route.fulfill({ status: 500, json: { error: (error as Error).message } }); }
  });
  return host;
}

export async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** A window's row or a balance's, by its label: the text of its parts. */
export const meter = (account: Locator, label: string) => account.getByRole('group', { name: label, exact: true });

/** Nothing of the account is cut off or reaches past it, and no two parts of a row overlap. */
export async function expectFits(account: Locator) {
  expect(await account.evaluate(root => {
    // A scroll width also counts a finger's reach over a button, which paints nothing (desktop-surfaces.css): measured without it.
    document.documentElement.style.setProperty('--phone-tap', '0px');
    const edge = root.getBoundingClientRect();
    const problems: string[] = [];
    for (const part of root.querySelectorAll<HTMLElement>('*')) {
      const box = part.getBoundingClientRect();
      if (!box.width || !part.checkVisibility() || part.closest('svg, input')) continue;
      if (box.left < edge.left - 1 || box.right > edge.right + 1) problems.push(`past the edge: ${part.className} ${part.textContent}`);
      if (part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== 'inline') problems.push(`cut off: ${part.className} ${part.textContent}`);
    }
    for (const row of root.querySelectorAll('[role=group]')) {
      const boxes = [...row.children].map(part => part.getBoundingClientRect());
      boxes.forEach((a, index) => boxes.slice(index + 1).forEach(b => {
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) problems.push(`overlap in ${row.textContent}`);
      }));
    }
    if (new Set([...root.querySelectorAll('.pf-inline-segments > label')].map(label => label.getBoundingClientRect().top)).size > 1) problems.push('the choices wrap');
    document.documentElement.style.removeProperty('--phone-tap');
    return problems;
  })).toEqual([]);
}
