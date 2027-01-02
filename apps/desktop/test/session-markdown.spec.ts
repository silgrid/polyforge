// carries: packages/ui/src/kit/SafeSessionMarkdown.tsx, packages/ui/src/kit/session-markdown.css, packages/ui/src/kit/code-highlight.ts, packages/ui/src/kit/code-highlight.css
import { expect, test } from '@playwright/test';
import { letterText } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';

test('a reply\'s fenced code is coloured by its language and keeps its text', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const reply = ['验证命令：', '', '```bash', 'npm test && echo "ok"', '```', '', '```unknown-lang', 'plain text', '```'].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '怎么验证？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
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

test('a reply\'s Markdown reads as pi-web\'s: a code card with its language and 复制, heading levels, tables across the column', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const reply = ['# 一级', '## 二级', '### 三级', '#### 四级', '', '> 引用的话', '', '[链接](https://example.test) 和 `行内代码`，**加粗**', '', '- 圆点', '', '1. 序号', '',
    '```ts', 'const a = 1;', '```', '', '| 列 | 值 |', '| --- | --- |', '| a | 1 |'].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '排版' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const markdown = page.locator('.session-markdown');
  await expect(markdown.locator('h1')).toHaveText('一级');
  const type = (selector: string) => markdown.locator(selector).first().evaluate(node => {
    const style = getComputedStyle(node);
    return [style.fontSize, style.fontWeight];
  });
  expect(await type('h1')).toEqual(['16.24px', '600']);
  expect(await type('h2')).toEqual(['15.12px', '600']);
  expect(await type('h3')).toEqual(['13.72px', '600']);
  expect(await type('h4')).toEqual(['13.72px', '600']);
  expect(await markdown.locator('blockquote').evaluate(node => getComputedStyle(node).borderInlineStartWidth)).toBe('3px');
  const link = markdown.locator('a');
  expect(await link.evaluate(node => getComputedStyle(node).textUnderlineOffset)).toBe('3px');
  await expect(link).toHaveCSS('text-decoration-line', 'none');
  await link.hover();
  await expect(link).toHaveCSS('text-decoration-line', 'underline');
  const inline = markdown.locator('p > code');
  await expect(inline).toHaveCSS('box-shadow', 'none');
  await expect(inline).toHaveCSS('border-width', '0px');
  await expect(inline).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.03)');
  const [text, muted] = await markdown.evaluate(node => ['--text', '--muted'].map(name => {
    const probe = document.createElement('i');
    probe.style.color = `var(${name})`;
    node.append(probe);
    const { color } = getComputedStyle(probe);
    probe.remove();
    return color;
  }));
  await expect(markdown.locator('strong')).toHaveCSS('color', text!);
  expect(await markdown.locator('li').evaluateAll(items => items.map(item => getComputedStyle(item, '::marker').color))).toEqual([muted, muted]);

  const card = markdown.locator('.session-code');
  await expect(card.locator('.session-code-language')).toHaveText('ts');
  expect(await card.locator('.session-code-head').evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(28);
  expect(await card.locator('pre').evaluate(node => getComputedStyle(node).fontFamily)).toMatch(/^"Noto Sans Mono", /);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copy = card.getByRole('button', { name: '复制' });
  await expect(copy).toHaveCSS('border-width', '0px');
  await copy.click();
  await expect(card.getByRole('button', { name: '已复制' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const a = 1;');

  const [table, column] = await Promise.all([markdown.locator('.session-markdown-table').boundingBox(), markdown.boundingBox()]);
  expect(Math.abs(table!.width - column!.width)).toBeLessThanOrEqual(1);
  expect(await type('th')).toEqual(['13px', '600']);
});

test('bold and italic closing after Chinese punctuation render without leftover asterisks, while English and code stay unchanged', async ({
  page,
  request,
}) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const cjk = [
    '**还没改。**工作流',
    '',
    '**「引号」**后面',
    '',
    '这是**（括号）**后面',
    '',
    '- **规模：**估 860 行',
    '',
    '**请看 `a.ts`。**然后',
    '',
    '*斜体。*后面',
  ].join('\n');
  const unchanged = [
    '**bold.**next',
    '',
    '2 ** 3 ** 4',
    '',
    '行内 `**代码。**字` 结束',
    '',
    '```text',
    '**代码块。**字',
    '```',
    '',
    '**未闭合。',
  ].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({
    json: {
      sessionId: 'seed-pi',
      context: {
        messages: [
          { role: 'user', content: '中文标点加粗' },
          { role: 'assistant', content: cjk },
          { role: 'user', content: '反例' },
          { role: 'assistant', content: unchanged },
        ],
        entryIds: ['u1', 'a1', 'u2', 'a2'],
        hasMore: false,
      },
    },
  }));
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const thread = page.getByRole('region', { name: '会话历史' });
  const answers = thread.locator('.session-markdown');
  await expect(answers).toHaveCount(2);

  const positive = answers.first();
  await expect(positive.locator('strong')).toHaveText(['还没改。', '「引号」', '（括号）', '规模：', '请看 a.ts。']);
  await expect(positive.locator('strong code')).toHaveText(['a.ts']);
  await expect(positive.locator('em')).toHaveText(['斜体。']);
  await expect(positive.locator('li')).toHaveText(['规模：估 860 行']);
  expect(await positive.innerText()).not.toContain('*');

  const negative = answers.last();
  await expect(negative.locator('strong')).toHaveCount(0);
  await expect(negative.locator('em')).toHaveCount(0);
  await expect(negative.locator('p')).toHaveText(['**bold.**next', '2 ** 3 ** 4', '行内 **代码。**字 结束', '**未闭合。']);
  await expect(negative.locator('p code')).toHaveText('**代码。**字');
  await expect(negative.locator('pre code')).toHaveText('**代码块。**字\n');
});

test('streaming replies and as-written letters render bold and italic closing after Chinese punctuation', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const letterBody = '**还没改。**工作流\n- **规模：**估 860 行\n*斜体。*后面';
  const incoming = letterText(
    { id: 'm-cjk', from: 'session:s-2', source: 'agent', sender: { own: true, name: '部署' } },
    letterBody,
  );
  const emitted = await request.post('/__fixture/emit', {
    data: { id: 'seed-pi', history: { role: 'user', content: [{ type: 'text', text: incoming }] } },
  });
  expect(emitted.ok()).toBe(true);

  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const thread = page.getByRole('region', { name: '会话历史' });
  const written = thread.locator('.session-markdown[data-as-written]');
  await expect(written.locator('strong')).toHaveText(['还没改。', '规模：']);
  await expect(written.locator('em')).toHaveText(['斜体。']);
  expect(await written.innerText()).not.toContain('*');

  await page.getByLabel('消息', { exact: true }).fill('继续');
  await page.getByLabel('消息', { exact: true }).press('Enter');
  const streaming = thread.locator('article[data-streaming] .session-markdown');
  await expect(streaming).toContainText('流式');

  const delta = '\n\n**还没改。**工作流，*斜体。*后面，**未闭合。';
  const streamed = await request.post('/__fixture/emit', {
    data: {
      id: 'seed-pi',
      event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } },
    },
  });
  expect(streamed.ok()).toBe(true);
  await expect(streaming.locator('strong')).toHaveText(['还没改。']);
  await expect(streaming.locator('em')).toHaveText(['斜体。']);
  await expect(streaming).toContainText('还没改。工作流，斜体。后面，**未闭合。');
});
