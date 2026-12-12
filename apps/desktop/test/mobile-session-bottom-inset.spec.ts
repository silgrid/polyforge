import { expect, test } from '@playwright/test';

test.describe.configure({ timeout: 45_000 });

for (const profile of ['android', 'ios', 'browser'] as const) {
  test(`the ${profile} composer ends at the bottom inset`, async ({ page, request }, info) => {
    const width = page.viewportSize()!.width;
    const height = profile === 'ios' ? 844 : width === 390 && profile === 'android' ? 873 : 800;
    const safe = profile === 'android' ? 24 : profile === 'ios' ? 34 : 0;
    await page.setViewportSize({ width, height });
    if (profile !== 'browser') await page.addInitScript(({ platform, inset }) => {
      Object.assign(window, { polyforgeClient: { platform, ...(platform === 'android' && {
        onBottomInset(listener: (px: number) => void) {
          listener(inset);
          Object.assign(window, { testBottomInset: listener });
          return () => {};
        },
      }) } });
    }, { platform: profile, inset: safe });
    if (profile === 'ios') {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: safe, bottomMax: safe } });
    }
    expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByTitle('Pi 历史', { exact: true }).click();
    const bar = page.locator('.session-composer-bar');
    await expect(bar).toBeVisible();
    const gap = () => bar.evaluate(row => window.innerHeight - row.getBoundingClientRect().bottom);
    await expect.poll(gap).toBe(safe);
    if (process.env.PHONE_RAW) await page.screenshot({ path: `${process.env.PHONE_RAW}/487-fixed-${profile}-${info.project.name}.png` });
    await page.getByLabel('消息', { exact: true }).focus();
    if (profile === 'ios') {
      await page.evaluate(() => document.documentElement.style.setProperty('--pf-keyboard-inset', '300px'));
    } else {
      if (profile === 'android') await page.evaluate(() => (window as unknown as { testBottomInset: (px: number) => void }).testBottomInset(0));
      await page.setViewportSize({ width, height: height - 300 });
    }
    await expect.poll(gap).toBe(profile === 'ios' ? 300 : 0);
    if (profile === 'ios') {
      await page.evaluate(() => document.documentElement.style.setProperty('--pf-keyboard-inset', '0px'));
    } else {
      await page.setViewportSize({ width, height });
      if (profile === 'android') await page.evaluate(px => (window as unknown as { testBottomInset: (px: number) => void }).testBottomInset(px), safe);
    }
    await expect.poll(gap).toBe(safe);
  });
}
