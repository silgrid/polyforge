// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/useMentionSearch.ts, packages/ui/src/session/session-mentions.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { test } from '@playwright/test';
import { checkFileMenu, checkMentionGroups, checkMentionOnDevice, checkMentionSent, checkMentionStarted, checkSlashPalette } from './composer-menus.ts';

test('on a phone / opens the command palette inside the screen and a tap chooses; /compact is written into the box', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'touch', info);
});

test('on a phone @ opens the file menu inside the screen and a tap writes the path', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'touch', info);
});

test('on a phone the four groups are one column inside the screen', async ({ page, request }, info) => {
  await checkMentionGroups(page, request, 'touch', info);
});

test('on a phone the four groups are one column inside the screen @phone-390-only', async ({ page, request }, info) => {
  await checkMentionGroups(page, request, 'touch', info);
});

test('on a phone send a mention: a tap chooses, the chips fit and the message carries the addresses', async ({ page, request }, info) => {
  await checkMentionSent(page, request, 'touch', info);
});

test('on a phone mention a session: a started one stays out of an empty @, appears when its name is typed and can be chosen @phone-390-only', async ({ page, request }) => {
  await checkMentionStarted(page, request, 'touch');
});

test('on a paired phone @ lists the sessions too, and one chosen goes out with its address', async ({ page, request }) => {
  await checkMentionOnDevice(page, request);
});
