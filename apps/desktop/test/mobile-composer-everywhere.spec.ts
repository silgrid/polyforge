// carries: packages/ui/src/session/Composer.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionPermissions.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/models/model-controls.css, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { lockButler, onPhone, prepare, sameControls, visit, world } from './composer-everywhere-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';

test.describe.configure({ timeout: 120_000 });

const wide = (page: Page) => page.evaluate(() => [...document.querySelectorAll('html, .session-view, .session-composer, .session-composer-bar')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className));

async function sameOnAPhone(page: Page) {
  await openPhoneApp(page, world);
  await lockButler(page);
  await prepare(page);
  await sameControls(page, onPhone);
  for (const place of onPhone) {
    await visit(page, place);
    expect(await wide(page), place.name).toEqual([]);
  }
}

test('on a phone the same controls in every session', async ({ page }) => { await sameOnAPhone(page); });
test('on a phone the same controls in every session @phone-390-only', async ({ page }) => { await sameOnAPhone(page); });
