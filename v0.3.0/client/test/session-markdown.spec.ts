// carries: v0.3.0/client/src/renderer/SafeSessionMarkdown.tsx, v0.3.0/client/src/renderer/session-markdown.css, v0.3.0/client/src/renderer/code-highlight.ts, v0.3.0/client/src/renderer/code-highlight.css
import { expect, test } from '@playwright/test';

// A reply's fenced code is coloured by its language through the shared highlighter (refractor); unknown languages stay plain.
test('a reply\'s fenced code is coloured by its language and keeps its text', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const reply = ['验证命令：', '', '```bash', 'npm test && echo "ok"', '```', '', '```unknown-lang', 'plain text', '```'].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '怎么验证？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const blocks = page.getByRole('region', { name: '会话历史' }).locator('.session-markdown pre');
  await expect(blocks).toHaveCount(2);
  const bash = blocks.first();
  await expect(bash).toHaveAttribute('data-language', 'bash');
  await expect(bash.locator('.token.string')).toHaveText('"ok"');
  await expect(bash).toHaveText('npm test && echo "ok"\n');
  const string = await bash.locator('.token.string').evaluate(node => getComputedStyle(node).color);
  const green = await bash.evaluate(node => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--green)';
    node.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  expect(string).toBe(green);
  await expect(blocks.last().locator('.token')).toHaveCount(0);
  await expect(blocks.last()).toHaveText('plain text\n');
});

test('a reply\'s Markdown takes plan §4: a code card with its language and 复制, heading levels, tables as wide as their content', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const reply = ['# 一级', '## 二级', '### 三级', '#### 四级', '', '> 引用的话', '', '[链接](https://example.test)', '',
    '```ts', 'const a = 1;', '```', '', '| 列 | 值 |', '| --- | --- |', '| a | 1 |'].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '排版' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const markdown = page.locator('.session-markdown');
  await expect(markdown.locator('h1')).toHaveText('一级');
  const type = (selector: string) => markdown.locator(selector).first().evaluate(node => {
    const style = getComputedStyle(node);
    return [style.fontSize, style.fontWeight];
  });
  expect(await type('h1')).toEqual(['18px', '700']);
  expect(await type('h2')).toEqual(['16px', '650']);
  expect(await type('h3')).toEqual(['14px', '650']);
  expect(await type('h4')).toEqual(['14px', '600']);
  expect(await markdown.locator('blockquote').evaluate(node => getComputedStyle(node).borderInlineStartWidth)).toBe('3px');
  expect(await markdown.locator('a').evaluate(node => getComputedStyle(node).textUnderlineOffset)).toBe('2px');

  const card = markdown.locator('.session-code');
  await expect(card.locator('.session-code-language')).toHaveText('ts');
  expect(await card.locator('.session-code-head').evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(28);
  expect(await card.locator('pre').evaluate(node => getComputedStyle(node).fontFamily)).toContain('IBM Plex Mono');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copy = card.getByRole('button', { name: '复制' });
  await copy.click();
  await expect(card.getByRole('button', { name: '已复制' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const a = 1;');

  // As wide as its content, not the column.
  const [table, column] = await Promise.all([markdown.locator('.session-markdown-table').boundingBox(), markdown.boundingBox()]);
  expect(table!.width).toBeLessThan(column!.width / 2);
  expect(await type('th')).toEqual(['12px', '600']);
});
