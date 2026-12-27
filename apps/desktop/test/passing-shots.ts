// A passing test's pictures, a page or an element shot into the test's own output directory, are for a reader: nothing
// asserts on them, so they are taken only with CLIENT_SHOTS=1 (playwright.config.ts). A shot the test reads (no path), one
// into a directory a spec's own *_SHOTS variable names, and Playwright's own of a failure are taken always.
import { basename } from 'node:path';
import { chromium, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** For a picture that takes more than the shot itself: another theme, another size. */
export const takesShots = process.env.CLIENT_SHOTS === '1';

function skipOn(target: Page | Locator) {
  const shared = Object.getPrototypeOf(target) as { screenshot: (options?: { path?: string }) => Promise<Buffer> };
  const take = shared.screenshot;
  shared.screenshot = async function (options) {
    const picture = options?.path?.startsWith(test.info().outputDir) && !/^test-(failed|finished)-/.test(basename(options.path));
    return picture ? Buffer.alloc(0) : take.call(this, options);
  };
}

/** Playwright exports no page class: it is reached through the first page of the worker's browser, and all pages share it. */
export function skipPassingShots() {
  const launch = chromium.launch.bind(chromium);
  let reached = false;
  chromium.launch = async options => {
    const browser = await launch(options);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async contextOptions => (await newContext(contextOptions)).once('page', page => {
      if (reached) return;
      reached = true;
      skipOn(page);
      skipOn(page.locator('html'));
    });
    return browser;
  };
}
