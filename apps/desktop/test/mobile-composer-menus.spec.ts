// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/useMentionSearch.ts, packages/ui/src/session/session-mentions.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
// The composer's 「/」 command palette and 「@」 file menu on a phone: the popup's fit runs at each width
// (playwright.config.ts); the state-only cases are session-composer-menus.spec.ts's. A tap chooses, the popup stays inside the screen, Enter still breaks the line.
import { test } from '@playwright/test';
import { checkFileMenu, checkMentionGroups, checkMentionOnDevice, checkMentionSent, checkSlashPalette } from './composer-menus.ts';

test('on a phone / opens the command palette inside the screen and a tap chooses; /compact is written into the box', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'touch', info);
});

test('on a phone @ opens the file menu inside the screen and a tap writes the path', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'touch', info);
});

test('on a phone mention a session: the three groups fit the screen and … adds five', async ({ page, request }, info) => {
  await checkMentionGroups(page, request, 'touch', info);
});

test('on a phone send a mention: a tap chooses, the chips fit and the message carries the addresses', async ({ page, request }, info) => {
  await checkMentionSent(page, request, 'touch', info);
});

test('on a paired phone @ lists the sessions too, and one chosen goes out with its address', async ({ page, request }) => {
  await checkMentionOnDevice(page, request);
});
