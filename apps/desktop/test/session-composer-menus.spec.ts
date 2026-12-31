// carries: packages/ui/src/session/ComposerMenus.tsx, packages/ui/src/session/composer-menu.css, packages/ui/src/session/slash-commands.ts, packages/ui/src/session/file-fuzzy.ts, packages/ui/src/session/useMentionSearch.ts, packages/ui/src/session/session-mentions.ts, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { test } from '@playwright/test';
import {
  checkCompactGuards, checkComposingKeys, checkEditedDraft, checkFileMenu, checkPaletteWithoutHostList, checkCommandlessPalette, checkSlashPalette,
  checkAgentMention, checkAgentsRefused, checkAnsweringFileMenu, checkMentionArrows, checkMentionColumns, checkMentionGroups, checkMentionLeftOut, checkMentionMark, checkMentionMarkBeforeAgents, checkMentionOnce, checkMentionRemoved, checkMentionRestored, checkMentionSearch, checkMentionSent, checkMentionStarted,
  checkMentionWithoutAihub, checkTruncatedIndex,
} from './composer-menus.ts';

test.use({ viewport: { width: 1440, height: 900 } });

test('typing / opens the command palette: it filters, a skill completes into the message, /compact completes, /model and /new run', async ({ page, request }, info) => {
  await checkSlashPalette(page, request, 'keys', info);
});

test('a session that offers no Harness commands lists /model and /new, says why, and stops /compact in the page', async ({ page, request }) => {
  await checkCommandlessPalette(page, request);
});

test('when the host cannot list the session\'s commands the palette still offers the page\'s own', async ({ page, request }) => {
  await checkPaletteWithoutHostList(page, request);
});

test('typing @ after whitespace opens the file menu: it filters, drills into folders and writes the path at the caret', async ({ page, request }, info) => {
  await checkFileMenu(page, request, 'keys', info);
});

test('a file index cut short by the host\'s cap says how many files it lists', async ({ page, request }) => {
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

test('the menu has two columns from 420 px and one below', async ({ page, request }, info) => {
  await checkMentionColumns(page, request, info);
});

test('a group lists five in two columns and three in one, and … adds five', async ({ page, request }, info) => {
  await checkMentionGroups(page, request, 'keys', info);
});

test('when answering on a wide screen, the one-column file menu starts with three rows', async ({ page }) => {
  await checkAnsweringFileMenu(page);
});

test('the arrow keys go down one column and on to the other', async ({ page, request }) => {
  await checkMentionArrows(page, request);
});

test('an agent is picked, shown, sent with its id and taken off again', async ({ page, request }) => {
  await checkAgentMention(page, request);
});

test('a session that starts no agent says why in the agents\' place, and the rest can be chosen', async ({ page, request }) => {
  await checkAgentsRefused(page, request);
});

test('mention a session: one that two AIHubs know is listed once, and the arrows go on past it', async ({ page, request }) => {
  await checkMentionOnce(page, request);
});

test('mention a session: a started one stays out of an empty @, appears when its name is typed, and goes again when cleared', async ({ page, request }) => {
  await checkMentionStarted(page, request, 'keys');
});

test('mention a session: typing searches by session, host, teammate and project, and a late answer is dropped', async ({ page, request }, info) => {
  await checkMentionSearch(page, request, info);
});

test('mention a session: an answer that comes in above the marked row leaves Enter on it', async ({ page, request }) => {
  await checkMentionMark(page, request);
});

test('mention a session: a first search keeps its marked file while the agents list is still loading', async ({ page, request }) => {
  await checkMentionMarkBeforeAgents(page, request);
});

test('mention a session: when the AIHub cannot be read its group says why and the rest can be chosen', async ({ page, request }, info) => {
  await checkMentionWithoutAihub(page, request, info);
});

test('mention a session: an AIHub left out is named under the list', async ({ page, request }, info) => {
  await checkMentionLeftOut(page, request, info);
});

test('send a mention: the message goes to this session with the addresses behind it, the box shows names', async ({ page, request }, info) => {
  await checkMentionSent(page, request, 'keys', info);
});

test('send a mention: a chip taken off takes its address with it; several AIHubs name theirs', async ({ page, request }) => {
  await checkMentionRemoved(page, request);
});

test('send a mention: a message that did not go comes back with its chips', async ({ page, request }) => {
  await checkMentionRestored(page, request);
});
