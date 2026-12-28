import { basename } from 'node:path';
import { chromium, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

function skipOn(target: Page | Locator) {
  const shared = Object.getPrototypeOf(target) as { screenshot: (options?: { path?: string }) => Promise<Buffer> };
  const take = shared.screenshot;
  shared.screenshot = async function (options) {
    const picture = options?.path?.startsWith(test.info().outputDir) && !/^test-(failed|finished)-/.test(basename(options.path));
    return picture ? Buffer.alloc(0) : take.call(this, options);
  };
}

/** Playwright exports no page class: it is reached through a page, and all pages share it. */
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
