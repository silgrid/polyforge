// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
// The composer's 「/」 command palette and 「@」 file menu on the desktop (polyforge#286 dev.30 SLASHCMD); the phones run
// the same checks in mobile-composer-menus.spec.ts.
import { test } from '@playwright/test';
import {
  checkCompactGuards, checkComposingKeys, checkEditedDraft, checkFileMenu, checkPaletteWithoutHostList, checkCommandlessPalette, checkSlashPalette,
  checkTruncatedIndex,
} from './composer-menus.ts';

test('typing / opens the command palette: it filters, a skill completes into the message, /compact completes, /model and /new run', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'keys', info);
});

test('a session that offers no Harness commands lists /model and /new, says why, and stops /compact in the page', async ({ page, request }) => {
  await checkCommandlessPalette(page, request, 'keys');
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
