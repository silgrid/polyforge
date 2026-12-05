// carries: apps/client/src/renderer/ComposerMenus.tsx, apps/client/src/renderer/composer-menu.css, apps/client/src/renderer/slash-commands.ts, apps/client/src/renderer/file-fuzzy.ts, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/App.tsx
// The composer's 「/」 command palette and 「@」 file menu on a phone, once per phone width (playwright.config.ts phone-*;
// polyforge#286 dev.30 SLASHCMD): a tap chooses, the popup stays inside the screen, Enter still breaks the line.
import { test } from '@playwright/test';
import { checkFileMenu, checkRestrictedPalette, checkSlashPalette, checkTruncatedIndex } from './composer-menus.ts';

test('on a phone / opens the command palette inside the screen and a tap chooses; /compact is written into the box', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'touch', info);
});

test('on a phone a restricted session lists /model and /new, says why, and stops /compact', async ({ page, request }) => {
  await checkRestrictedPalette(page, request, 'touch');
});

test('on a phone @ opens the file menu inside the screen and a tap writes the path', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'touch', info);
});

test('on a phone a file index cut short says the index is incomplete', async ({ page, request }) => {
  await checkTruncatedIndex(page, request);
});
