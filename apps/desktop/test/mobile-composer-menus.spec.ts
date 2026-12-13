// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
// The composer's 「/」 command palette and 「@」 file menu on a phone: the popup's fit runs at each width, state-only
// cases at 390 (playwright.config.ts). A tap chooses, the popup stays inside the screen, Enter still breaks the line.
import { test } from '@playwright/test';
import { checkFileMenu, checkCommandlessPalette, checkSlashPalette, checkTruncatedIndex } from './composer-menus.ts';

test('on a phone / opens the command palette inside the screen and a tap chooses; /compact is written into the box', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'touch', info);
});

test('on a phone a session that offers no Harness commands lists /model and /new, says why, and stops /compact @phone-390-only', async ({ page, request }) => {
  await checkCommandlessPalette(page, request, 'touch');
});

test('on a phone @ opens the file menu inside the screen and a tap writes the path', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'touch', info);
});

test('on a phone a file index cut short says the index is incomplete @phone-390-only', async ({ page, request }) => {
  await checkTruncatedIndex(page, request);
});
