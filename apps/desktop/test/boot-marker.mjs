export function readBoot(page) {
  return page.evaluate(() => {
    const { pfBoot, pfFatal } = document.documentElement.dataset;
    const fatal = ((window)).__pfFatal;
    return { boot: pfBoot === 'ready' || pfBoot === 'fatal' ? pfBoot : null, fatal: pfFatal ?? null,
      detail: fatal ? { code: fatal.code, message: fatal.message, at: fatal.at } : null };
  });
}

export async function waitForBoot(page, timeout = 30_000) {
  await page.waitForFunction(() => document.documentElement.dataset.pfBoot === 'ready' ||
    document.documentElement.dataset.pfFatal !== undefined, undefined, { timeout });
  return readBoot(page);
}

export function describeBoot(state) {
  return state.fatal ? `fatal ${state.fatal}: ${state.detail?.message ?? '(no window.__pfFatal)'}` : `boot ${state.boot ?? 'pending'}`;
}

export async function expectBooted(page, timeout = 30_000) {
  const state = await waitForBoot(page, timeout).catch(async error => {
    if (error?.name !== 'TimeoutError') throw error;
    const now = await readBoot(page).catch(() => ({ boot: null, fatal: null, detail: null }));
    throw new Error(`host page did not start within ${timeout / 1000} s at ${page.url()}: ${describeBoot(now)} ` +
      '(no data-pf-boot: not the Polyforge page, or its first screen never rendered)');
  });
  if (state.boot !== 'ready' || state.fatal !== null) throw new Error(`host page did not start: ${describeBoot(state)}`);
  return state;
}
