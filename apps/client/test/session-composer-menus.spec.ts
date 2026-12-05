// carries: apps/client/src/renderer/ComposerMenus.tsx, apps/client/src/renderer/composer-menu.css, apps/client/src/renderer/slash-commands.ts, apps/client/src/renderer/file-fuzzy.ts, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/App.tsx
// The composer's 「/」 command palette and 「@」 file menu on the desktop (polyforge#286 dev.30 SLASHCMD); the phones run
// the same checks in mobile-composer-menus.spec.ts.
import { test } from '@playwright/test';
import {
  checkCompactGuards, checkComposingKeys, checkEditedDraft, checkFileMenu, checkPaletteWithoutHostList, checkRestrictedPalette, checkSlashPalette,
  checkTruncatedIndex,
} from './composer-menus.ts';

test('typing / opens the command palette: it filters, a skill completes into the message, /compact completes, /model and /new run', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'keys', info);
});

test('a session under a restricted permission profile lists /model and /new, says why, and stops /compact in the page', async ({ page, request }) => {
  await checkRestrictedPalette(page, request, 'keys');
});

test('when the host cannot list the session\'s commands the palette still offers the page\'s own', async ({ page, request }) => {
  await checkPaletteWithoutHostList(page, request);
});

test('typing @ after whitespace opens the file menu: it filters, drills into folders and writes the path at the caret', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'keys', info);
});

test('a file index cut short by the host\'s cap says the index is incomplete', async ({ page, request }) => {
  await checkTruncatedIndex(page, request);
});

test('a draft written by 从此处编辑 opens no @ menu by itself; typing opens it', async ({ page, request }) => {
  await checkEditedDraft(page, request);
});

test('/compact with an attachment is stopped in the page; a steer during a compaction reads as its reason', async ({ page, request }) => {
  await checkCompactGuards(page, request);
});

test('an input method composing text keeps Enter, Tab and the arrows while a menu is open', async ({ page, request }) => {
  await checkComposingKeys(page, request);
});
