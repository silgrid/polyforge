// carries: packages/ui/src/session/SessionQuestions.tsx, packages/ui/src/session/SessionDialog.tsx, packages/ui/src/session/session-questions.css, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { answerThree, ask, boxOf, button, card, expectLastRow, one, openClaude, openTurn, option, other, own, replies, send, three } from './session-questions-fixture.ts';

test.use({ viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ page, request }) => openTurn(page, request));

const tabs = (page: Page) => card(page).getByRole('tab');
const at = (page: Page) => card(page).getByRole('tab', { selected: true });

test('three questions share a card: a tab for each, the first in view, nothing to hand in yet', async ({ page, request }) => {
  await ask(page, request, three);
  await expect(tabs(page)).toHaveText(['页面', '检查', '问题 3']);
  await expect(at(page)).toHaveText('页面');
  await expect(card(page)).toHaveAccessibleName('这次先改哪个页面？');
  await expect(card(page).locator('.session-dialog-source')).toHaveCount(0);
  await expect(button(page, '提交答复')).toBeDisabled();
  await tabs(page).nth(0).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(at(page)).toHaveText('问题 3');
  await expect(at(page)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(at(page)).toHaveText('页面');
  await ask(page, request, three, { agent: '检查代码风格' });
  await expect(card(page).locator('.session-dialog-source')).toHaveText('子代理「检查代码风格」');
});

test('a choice goes on to the next question not answered; several choices wait for 「下一题」', async ({ page, request }) => {
  await ask(page, request, three);
  await option(page, '工单页').click();
  await expect(tabs(page)).toHaveText(['已答 页面', '检查', '问题 3']);
  await expect(at(page)).toHaveText('检查');
  await expect(button(page, '提交答复')).toBeDisabled();
  await option(page, '类型检查').click();
  await expect(card(page).getByRole('checkbox', { checked: true })).toHaveText(['类型检查']);
  await expect(at(page)).toHaveText('已答 检查');
  await button(page, '下一题').click();
  await expect(at(page)).toHaveText('问题 3');
  await option(page, '发送答案').click();
  await expect(at(page)).toHaveText('已答 问题 3');
  await expect(send(page)).toBeEnabled();
  expect(await replies(request)).toEqual([]);
});

test('an answer changed before handing in is the one sent, once, with several choices in the order they are listed', async ({ page, request }) => {
  await ask(page, request, three);
  await option(page, '会话页').click();
  await option(page, '出图给我看').click();
  await option(page, '单元测试').click();
  await button(page, '下一题').click();
  await option(page, '提交答复').click();
  await tabs(page).nth(0).click();
  await option(page, '两个一起').click();
  await expect(at(page)).toHaveText('已答 页面');
  await send(page).click();
  await expect(card(page)).toHaveCount(0);
  expect(await replies(request)).toEqual([['两个一起', '单元测试, 出图给我看', '提交答复']]);
});

test('「其他…」 turns its row into a field: empty it is no answer, and a choice made after it leaves its text out', async ({ page, request }) => {
  await ask(page, request, three.slice(0, 1).concat(three.slice(2)));
  await option(page, '会话页').click();
  await other(page).click();
  await expect(own(page)).toBeFocused();
  await expect(send(page)).toBeDisabled();
  await own(page).fill('   ');
  await expect(send(page)).toBeDisabled();
  await own(page).fill('交回答案');
  await expect(send(page)).toBeEnabled();
  await option(page, '发送答案').click();
  await expect(own(page)).toHaveCount(0);
  await send(page).click();
  await expect(card(page)).toHaveCount(0);
  expect(await replies(request)).toEqual([['会话页', '发送答案']]);
});

test('several choices and 「其他…」 go together, the text last', async ({ page, request }) => {
  await ask(page, request, three.slice(1, 2));
  await expect(tabs(page)).toHaveCount(0);
  await expect(button(page, '提交答复')).toBeDisabled();
  await other(page).click();
  await own(page).fill(' 真手机上看 ');
  await option(page, '浏览器测试').click();
  await option(page, '类型检查').click();
  expect(await replies(request)).toEqual([]);
  await button(page, '提交答复').click();
  await expect(card(page)).toHaveCount(0);
  expect(await replies(request)).toEqual([['类型检查, 浏览器测试, 真手机上看']]);
});

test('one question with one answer has no tabs and is answered by a click', async ({ page, request }) => {
  await ask(page, request, one);
  await expect(card(page)).toHaveAccessibleName('检查: 发布前要不要先跑一遍完整检查？');
  await expect(tabs(page)).toHaveCount(0);
  await expect(button(page, '提交答复')).toHaveCount(0);
  await option(page, '跑完整检查').click();
  await expect(card(page)).toHaveCount(0);
  expect(await replies(request)).toEqual([['跑完整检查']]);
});

test('what is chosen and typed outlives a lost connection and another session, and goes with a reload', async ({ page, request }) => {
  await ask(page, request, three);
  await answerThree(page);
  const kept = async () => {
    await expect(tabs(page)).toHaveText(['已答 页面', '已答 检查', '已答 问题 3']);
    await expect(own(page)).toHaveValue('交回答案');
    await expect(own(page)).not.toBeFocused();
  };
  await card(page).evaluate(node => node.setAttribute('data-before', ''));
  expect((await request.post('/__fixture/drop', { data: { id: 'seed-claude', failures: 0 } })).ok()).toBe(true);
  await expect(card(page).and(page.locator(':not([data-before])'))).toBeVisible();
  await kept();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(card(page)).toBeHidden();
  await openClaude(page);
  await kept();
  await page.reload();
  await expect(tabs(page)).toHaveText(['页面', '检查', '问题 3']);
  await expect(card(page).locator('[aria-pressed="true"], [aria-checked="true"]')).toHaveCount(0);
});

test('「取消答复」 cancels the whole card once; the card keeps its height and its buttons their place from tab to tab', async ({ page, request }) => {
  await ask(page, request, three);
  const place = async () => ({ height: (await boxOf(card(page))).height, cancel: await boxOf(button(page, '取消答复')) });
  const first = await place();
  for (const index of [1, 2]) {
    await tabs(page).nth(index).click();
    expect(await place()).toEqual(first);
  }
  await option(page, '发送答案').click();
  await button(page, '取消答复').click();
  await expect(card(page)).toHaveCount(0);
  expect(await replies(request)).toEqual(['cancelled']);
});

test('rows of 28px touch, and the last one ends with the buttons: with tabs, without, in a narrow pane, and with a field in it', async ({ page, request }) => {
  const rows = async () => {
    const boxes = await Promise.all((await card(page).locator('.session-question-panels .session-dialog-option:visible').all()).map(boxOf));
    for (const [index, box] of boxes.entries()) {
      expect(box.height).toBe(28);
      if (index) expect(box.y).toBe(boxes[index - 1]!.y + 28);
    }
    expect((await boxOf(other(page))).height).toBe(28);
    return boxes;
  };
  const field = async () => {
    await other(page).click();
    expect((await boxOf(own(page))).width).toBeGreaterThanOrEqual(200);
    await expectLastRow(page, own(page));
  };
  await ask(page, request, three);
  await tabs(page).nth(1).click();
  const last = (await rows()).at(-1)!;
  expect((await boxOf(other(page))).y).toBe(last.y + 28);
  await expectLastRow(page, other(page));
  await field();
  await ask(page, request, one);
  await rows();
  await expectLastRow(page, other(page));
  await field();
  await page.setViewportSize({ width: 370, height: 800 });
  for (const questions of [three, one]) {
    await ask(page, request, questions);
    expect((await boxOf(card(page))).width).toBeLessThan(360);
    await rows();
    await expectLastRow(page, other(page));
  }
});

test('a question with four choices is seen whole, buttons and all, in low windows', async ({ page, request }) => {
  const four = [{ ...one[0]!, options: [...one[0]!.options, { label: '先放着' }] }];
  for (const size of [{ width: 1280, height: 720 }, { width: 1100, height: 740 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await ask(page, request, four);
    expect(await card(page).evaluate(node => node.parentElement!.scrollHeight - node.parentElement!.clientHeight), JSON.stringify(size)).toBe(0);
    await expect(button(page, '取消答复')).toBeInViewport({ ratio: 1 });
  }
});

test('a last choice too long for the buttons takes the line, and they the next', async ({ page, request }) => {
  await page.setViewportSize({ width: 520, height: 740 });
  const choice = '跑完整检查，再把每一步的结果都写进工单里，全部看过以后再发布到开发渠道去给大家用';
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog: { id: 'long', method: 'select', title: '怎么做？', options: ['直接发布', choice] } } })).ok()).toBe(true);
  const [last, cancel] = [await boxOf(option(page, choice)), await boxOf(button(page, '取消答复'))];
  expect(cancel.y).toBeGreaterThanOrEqual(last.y + last.height);
});

test('what is said of the answer comes under the last row: sent, expired, refused', async ({ page, request }) => {
  await ask(page, request, three);
  await answerThree(page);
  const refusal = page.getByRole('dialog').getByRole('button', { name: '稍后', exact: true });
  let refuse = false;
  await page.route(/\/api\/agent\/seed-claude$/, route => route.request().postDataJSON()?.type !== 'extension_ui_response' ? route.fallback()
    : route.fulfill(refuse ? { status: 401, json: { error: '登录已过期，请重新输入主机密钥。', accepted: false } } : { json: { success: true, data: null } }));
  await send(page).click();
  await expectLastRow(page, own(page), '已提交答复，等待主机确认。');
  await ask(page, request, one);
  await option(page, '跑完整检查').click();
  await expectLastRow(page, other(page), '已提交答复，等待主机确认。');
  await ask(page, request, one, { expiresAt: Date.now() + 1_500 });
  await expect(card(page).getByText('请求期限已过。')).toBeVisible();
  await expectLastRow(page, other(page), '请求期限已过。');
  refuse = true;
  await ask(page, request, three);
  await answerThree(page);
  await send(page).click();
  await refusal.click();
  await expectLastRow(page, own(page), '已拒绝：');
  await expect(card(page).getByRole('alert')).toHaveText(/原文已保留。$/);
  await expect(own(page)).toHaveValue('交回答案');
});
