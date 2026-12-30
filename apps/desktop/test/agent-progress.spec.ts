// carries: packages/ui/src/session/AwaitedLetters.tsx, packages/ui/src/kit/AgentProgressLine.tsx, packages/ui/src/kit/agent-progress.css, packages/ui/src/kit/agent-party.ts, packages/ui/src/kit/poll.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/messaging/AgentRounds.tsx, packages/ui/src/messaging/agent-round.ts, packages/ui/src/messaging/agent-rounds.css, packages/contract/src/agent-index.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentIndex, AgentRound } from '@polyforge/contract';
import { awaiting, command, gateway, lost, others, packing, queued, question, routeRounds, stopped, stoppedUnknown, toStarted, working } from './agent-progress-fixture.ts';
import { parent, review, spawnWorld, tests } from './agent-spawn-fixture.ts';
import { signIn } from './page-fixture.ts';

const pane = (page: Page) => page.getByRole('main', { name: '当前会话' });
const awaited = (page: Page) => page.locator('.session-meta .session-awaited');
const background = (page: Page) => page.locator('.session-meta').getByRole('button', { name: /^后台：/ });
const letters = (page: Page) => page.getByRole('list', { name: '等回信的信' }).getByRole('listitem');

/** No started session beside the awaited. */
const alone = { testing: 'done' as const, archived: [review, tests] };

async function open(page: Page, rounds: { away: AgentRound[]; local?: AgentRound[]; missing?: AgentIndex['missing'] }, options: Parameters<typeof spawnWorld>[0] = alone) {
  expect((await page.request.post('/__fixture/reset', { data: spawnWorld(options) })).ok()).toBe(true);
  const reads = await routeRounds(page, rounds);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '修登录超时 Claude Code', exact: true }).click();
  await expect(pane(page).getByText('代码审查回来了，我现在改这一处。')).toBeVisible();
  return reads;
}

test.use({ viewport: { width: 1280, height: 800 } });

test('a letter that waits for its answer is above the message box: who it waits for, how far they are and their last words', async ({ page }) => {
  await page.clock.install();
  const rounds = { away: [gateway(working), stopped, ...others], local: [] };
  await open(page, rounds);
  for (const [progress, words] of [
    [working, '对方在做，已 12 分钟 「/login 的超时改好了，正在补两条断网重试的测试，补完就跑整套。」'],
    [command, '对方在做，已 19 分钟 · 正在运行命令，已 6 分钟 「测试补好了，现在跑网关的整套测试，大概要 10 分钟。」'],
    [awaiting, '在等对方主人确认，已 4 分钟 「要把改动推到测试环境，等你点头。」'],
    [lost, '对方主机失联，已 18 分钟'],
    [queued, '对方在忙别的，还没轮到，已 9 分钟'],
    [undefined, '还没回'],
  ] as const) {
    rounds.away = [gateway(progress), stopped, ...others];
    await page.clock.setSystemTime(Date.now());
    await page.clock.fastForward(15_000);
    await expect(awaited(page)).toHaveText(`等李然的「网关限流」回信 · ${words}`, { useInnerText: true });
    expect(await awaited(page).locator('.session-awaited-name').evaluate(name => {
      const text = document.createRange();
      text.selectNodeContents(name);
      return text.getBoundingClientRect().width - name.getBoundingClientRect().width;
    })).toBeLessThan(1 / 64);
  }
  await expect(awaited(page)).toHaveAccessibleName('等李然的「网关限流」回信 · 还没回');
});

test('several letters are counted, left of 后台, and the list says each; once all are answered the focus goes to the message box', async ({ page }) => {
  await page.clock.install();
  const rounds = { away: [gateway(command), packing], local: [] as AgentRound[] };
  await open(page, rounds, { testing: 'awaiting', reviewing: true });
  await expect(awaited(page)).toHaveText('等 2 封回信');
  await expect(background(page)).toHaveText('后台 2 · 1 个待确认');
  const [left, right] = [(await awaited(page).boundingBox())!, (await background(page).boundingBox())!];
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);
  await awaited(page).click();
  await expect(letters(page)).toHaveText([
    `李然的「网关限流」${question}对方在做，已 19 分钟 · 正在运行命令，已 6 分钟 · 用了 31 次工具「测试补好了，现在跑网关的整套测试，大概要 10 分钟。」`,
    '「打安装包」（mac-mini）把今天的改动打成 Mac 安装包，装上看一眼登录页，好了告诉我对方在做，已 33 分钟 · 正在运行命令，已 2 分钟 · 用了 9 次工具「依赖装好了，正在打包，打完会自己装一遍。」']);
  rounds.away = [];
  await page.clock.fastForward(15_000);
  await expect(awaited(page)).toHaveCount(0);
  await expect(pane(page).getByRole('textbox', { name: '消息', exact: true })).toBeFocused();
});

test('an AIHub that does not answer once is asked again, and the letter is back', async ({ page }) => {
  await page.clock.install();
  const rounds: Parameters<typeof routeRounds>[1] = { away: [gateway(working)], local: [] };
  await open(page, rounds);
  await expect(awaited(page)).toContainText('对方在做');
  rounds.away = [];
  rounds.missing = [{ profile: 'default', reason: '3 秒没有回应' }];
  await page.clock.fastForward(15_000);
  await expect(awaited(page)).toHaveCount(0);
  rounds.away = [gateway(working)];
  rounds.missing = [];
  await page.clock.fastForward(15_000);
  await expect(awaited(page)).toContainText('对方在做');
});

test('in a narrow pane the name gives way first, and what they do stays whole', async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1100, height: 800 });
  const rounds = { away: [gateway(working)], local: [] };
  for (const [options, words] of [
    [alone, ['对方在做，已 19 分钟', '等确认，已 4 分钟', '失联，已 18 分钟', '还没轮到，已 9 分钟', '还没回']],
    [{ testing: 'awaiting', reviewing: true }, ['对方在做', '等确认', '失联', '还没轮到', '还没回']],
  ] as const) {
    await page.unrouteAll();
    await open(page, rounds, options);
    for (const [index, progress] of [command, awaiting, lost, queued, undefined].entries()) {
      rounds.away = [gateway(progress)];
      await page.clock.setSystemTime(Date.now());
      await page.clock.fastForward(15_000);
      await expect(awaited(page)).toHaveText(`李然的「网关限流」 ${words[index]}`, { useInnerText: true });
      const [name, state] = await awaited(page).evaluate(button => [...button.querySelectorAll<HTMLElement>(':scope > span')].filter(part => part.checkVisibility())
        .map(part => ({ width: part.clientWidth, cut: part.scrollWidth > part.clientWidth })));
      expect(name!.width).toBeGreaterThanOrEqual(33);
      expect(state!.cut).toBe(false);
      expect(await awaited(page).evaluate(button => button.lastElementChild!.getBoundingClientRect().right <= button.getBoundingClientRect().right)).toBe(true);
    }
  }
});

test('a started session is not among the awaited', async ({ page }) => {
  await page.clock.install();
  const rounds = { away: [gateway(working)], local: [toStarted] };
  const reads = await open(page, rounds, {});
  await expect(background(page)).toHaveText('后台 1');
  await expect(awaited(page)).toContainText('等李然的「网关限流」回信');
  rounds.away = [];
  await page.clock.fastForward(15_000);
  await expect(awaited(page)).toHaveCount(0);
  const before = reads.length;
  await page.clock.fastForward(60_000);
  await page.waitForTimeout(200);
  expect(reads.length).toBe(before);
});

test('with nothing awaited it asks once a turn, and goes on asking only while a letter waits', async ({ page }) => {
  await page.clock.install();
  const rounds = { away: [stopped, ...others], local: [] };
  const reads = await open(page, rounds);
  await expect.poll(() => reads.length).toBe(1);
  await page.clock.fastForward(60_000);
  await page.waitForTimeout(200);
  expect(reads.length).toBe(1);

  await pane(page).getByRole('textbox', { name: '消息', exact: true }).fill('写信问一下网关那边');
  await pane(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(pane(page).getByRole('button', { name: '停止', exact: true })).toBeVisible();
  rounds.away = [gateway(working)];
  await page.waitForTimeout(200);
  expect(reads.length).toBe(1);
  expect((await page.request.post('/__fixture/release', { data: { id: parent } })).ok()).toBe(true);
  await expect(awaited(page)).toContainText('对方在做');
  await page.waitForTimeout(200);
  expect(reads.length).toBe(2);
  for (const count of [3, 4]) {
    await page.clock.fastForward(15_000);
    await expect.poll(() => reads.length).toBe(count);
  }
  expect(new Set(reads)).toEqual(new Set(['?away=200&local=200']));
});

test('the list of rounds says how far the other side is, and a stopped one what its session does now', async ({ page }) => {
  await open(page, { away: [gateway(command), stopped, stoppedUnknown, ...others], local: [] });
  await page.getByRole('button', { name: '团队消息', exact: true }).click();
  const panel = page.getByRole('complementary', { name: '团队消息', exact: true });
  await panel.getByRole('tab', { name: 'Agent', exact: true }).click();
  const said = (title: string) => panel.locator('.team-messages-row').filter({ hasText: title }).evaluate(row =>
    [row.querySelector('.agent-round-state')!.textContent, row.querySelector('.agent-progress')?.textContent]);
  await expect(panel.locator('.team-messages-row')).toHaveCount(7);
  expect(await said('登录页断网')).toEqual(['还没回', '对方在做，已 19 分钟 · 正在运行命令，已 6 分钟「测试补好了，现在跑网关的整套测试，大概要 10 分钟。」']);
  expect(await said('构建为什么红了')).toEqual(['停下了，没回信', '它的会话现在在忙，已 5 分钟']);
  expect(await said('缓存要不要清')).toEqual(['停下了，没回信', undefined]);
  expect(await said('测试库的连接数')).toEqual(['还没回', '对方在忙别的，还没轮到，已 9 分钟']);
  expect(await said('接口文档缺两段')).toEqual(['还没回', '在等对方主人确认，已 4 分钟「要把改动推到测试环境，等你点头。」']);
  expect(await said('图片压缩')).toEqual(['还没回', '对方主机失联，已 18 分钟']);
  expect(await said('税率表')).toEqual(['还没回', undefined]);
  await panel.locator('.team-messages-row').filter({ hasText: '登录页断网' }).click();
  await expect(panel.getByRole('region', { name: '这件事的来往' }).locator('.agent-progress'))
    .toHaveText('对方在做，已 19 分钟 · 正在运行命令，已 6 分钟 · 用了 31 次工具「测试补好了，现在跑网关的整套测试，大概要 10 分钟。」');
  await panel.locator('.team-messages-row').filter({ hasText: '缓存要不要清' }).click();
  const round = panel.getByRole('region', { name: '这件事的来往' });
  await expect(round.locator('.agent-round-parties')).toContainText('停下了，没回信');
  await expect(round.getByRole('listitem')).toHaveCount(1);
  await expect(round.locator('.agent-progress')).toHaveCount(0);
});
