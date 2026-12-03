// The host page's boot marker as every test reads it (README「页面启动标记」): Playwright specs, the Electron smokes
// (local-workstation-smoke.mjs) and the release kit's UI smokes (R lib/smoke/*.mjs import this file from the release's
// client source). The page sets <html data-pf-boot="ready"> once its first screen rendered, or data-pf-fatal="<code>"
// with window.__pfFatal = { code, message, at } and the 「页面无法启动」 screen when it could not start.
// `page` is any Playwright Page (also an Electron window).

/** @typedef {{ code: string, message: string, at: string }} BootFatal */
/** @typedef {{ boot: 'ready' | 'fatal' | null, fatal: string | null, detail: BootFatal | null }} BootState */

/** The marker now, without waiting. @returns {Promise<BootState>} */
export function readBoot(page) {
  return page.evaluate(() => {
    const { pfBoot, pfFatal } = document.documentElement.dataset;
    const fatal = /** @type {{ __pfFatal?: BootFatal }} */ (/** @type {unknown} */ (window)).__pfFatal;
    return { boot: pfBoot === 'ready' || pfBoot === 'fatal' ? pfBoot : null, fatal: pfFatal ?? null,
      detail: fatal ? { code: fatal.code, message: fatal.message, at: fatal.at } : null };
  });
}

/** Waits until the page is ready or fatal (whichever first) and returns the marker. @returns {Promise<BootState>} */
export async function waitForBoot(page, timeout = 30_000) {
  await page.waitForFunction(() => document.documentElement.dataset.pfBoot === 'ready' ||
    document.documentElement.dataset.pfFatal !== undefined, undefined, { timeout });
  return readBoot(page);
}

/** One line for logs and assertion messages. */
export function describeBoot(state) {
  return state.fatal ? `fatal ${state.fatal}: ${state.detail?.message ?? '(no window.__pfFatal)'}` : `boot ${state.boot ?? 'pending'}`;
}

/** Waits for the boot and throws unless the page is ready and not fatal. @returns {Promise<BootState>} */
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
