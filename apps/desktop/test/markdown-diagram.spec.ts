// carries: apps/desktop/src/renderer/MarkdownDiagram.tsx, apps/desktop/src/renderer/svg-sanitize.ts, apps/desktop/src/renderer/mermaid-render.ts, apps/desktop/src/renderer/elk-unsupported.ts, apps/desktop/src/renderer/markdown-diagram.css, apps/desktop/src/renderer/SafeSessionMarkdown.tsx, apps/desktop/src/renderer/ThemeMenu.tsx
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { chooseTheme } from './theme-mist-fixture.ts';

// A settled reply's ```svg and ```mermaid fences are pictures: sanitised, inline, in the theme's colours, in a card like
// the code card (pi-web's PreviewFrame): a head with the language, then 「SVG」 (the picture as a file) and 源代码 / 预览.

const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');

/** Opens the Pi history session with one assistant reply (on a phone through the session navigation). */
const historyRoute = /\/api\/sessions\/seed-pi(?:\/context)?\?/;
/** The session's history as the host answers it: `turns`, each a prompt and its reply. */
async function history(page: Page, turns: [string, string][]) {
  await page.unroute(historyRoute);
  await page.route(historyRoute, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: turns.flatMap(([prompt, answer]) => [{ role: 'user', content: prompt }, { role: 'assistant', content: answer }]),
    entryIds: turns.flatMap((_, i) => [`u${i}`, `a${i}`]), hasMore: false,
  } } }));
}

async function reply(page: Page, text: string) {
  await history(page, [['画图', text]]);
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  const session = page.getByRole('button', { name: 'Pi 历史 Pi', exact: true });
  const navigation = page.getByRole('button', { name: '会话导航', exact: true });
  await expect(session.or(navigation).first()).toBeVisible();
  if (!(await session.isVisible())) await navigation.click();
  await session.click();
  return page.getByRole('region', { name: '会话历史' }).locator('.session-markdown');
}

const download = (card: Locator) => card.getByRole('button', { name: '下载文件 (SVG)', exact: true });

/** The card's one head, the first thing in it: the language on the left, the buttons on the right. */
async function cardHead(card: Locator, language: string) {
  const head = card.locator('.session-code-head');
  await expect(head).toHaveCount(1);
  await expect(head.locator('.session-code-language')).toHaveText(language);
  const [cardBox, headBox, name] = await Promise.all([card.boundingBox(), head.boundingBox(), head.locator('.session-code-language').boundingBox()]);
  expect(Math.abs(headBox!.y - cardBox!.y)).toBeLessThanOrEqual(1.5);
  expect(name!.x - headBox!.x).toBeLessThan(16);
  const buttons = head.getByRole('button');
  const last = (await buttons.last().boundingBox())!;
  expect(headBox!.x + headBox!.width - (last.x + last.width)).toBeLessThan(16);
  expect((await buttons.first().boundingBox())!.x).toBeGreaterThan(name!.x + name!.width);
  return head;
}

/**
 * A picture's card: its head over the picture with 「SVG」 and 源代码; 源代码 shows the code under the same head (预览 and
 * 复制 in it, the head where it was), 预览 the picture again.
 */
async function checkCard(card: Locator, language: 'svg' | 'mermaid', code: string) {
  const name = language === 'svg' ? 'SVG' : 'Mermaid';
  const head = await cardHead(card, language);
  const picture = card.getByRole('img');
  await expect(picture).toHaveCount(1);
  expect((await head.boundingBox())!.y + (await head.boundingBox())!.height).toBeLessThanOrEqual((await picture.boundingBox())!.y);
  await expect(head.getByRole('button')).toHaveText(['SVG', '源代码']);
  await expect(download(head)).toHaveAttribute('title', '下载文件 (SVG)');
  const toggle = head.getByRole('button', { name: '源代码', exact: true });
  await expect(toggle).toHaveAttribute('title', `显示 ${name} 源码`);
  await expect(toggle).toBeEnabled();
  const before = (await head.boundingBox())!;

  await toggle.click();
  await expect(picture).toHaveCount(0);
  await cardHead(card, language);
  await expect(head.getByRole('button')).toHaveText(['预览', '复制']);
  await expect(head.getByRole('button', { name: '预览', exact: true })).toHaveAttribute('title', `预览 ${name} ${language === 'svg' ? '图片' : '图表'}`);
  await expect(card.locator('pre')).toHaveText(`${code}\n`);
  const after = (await head.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(0.5);

  await head.getByRole('button', { name: '预览', exact: true }).click();
  await expect(picture).toHaveCount(1);
  await expect(head.getByRole('button')).toHaveText(['SVG', '源代码']);
}

const emit = async (request: APIRequestContext, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event } })).ok()).toBe(true);

/** The theme's text colour, as the page resolves --text. */
const textColour = (page: Page) => page.evaluate(() => {
  const probe = document.createElement('span');
  probe.style.color = 'var(--text)';
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
});

test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/reset')).ok()).toBe(true); });

test('an SVG fence loses script, event attributes, foreignObject and every reference outside the picture', async ({ page }) => {
  const svg = [
    '<svg viewBox="0 0 200 80" onload="window.__svgRan = 1">',
    '<script>window.__svgRan = 2</script>',
    '<defs><linearGradient id="g"><stop offset="0" stop-color="#245bce"/></linearGradient>',
    '<rect id="cell" width="10" height="10"/></defs>',
    '<style>.box { fill: url(#g); } .leak { background: url(https://example.test/a.png); stroke: rgb(4, 5, 6); }',
    ':host { position: fixed; inset: 0; }</style>',
    '<foreignObject width="100" height="20"><div xmlns="http://www.w3.org/1999/xhtml">外来内容</div></foreignObject>',
    '<a href="https://example.test/"><text x="10" y="20">链接文字</text></a>',
    '<image href="https://example.test/x.png" width="10" height="10"/>',
    '<use href="#cell" x="20"/><use xlink:href="https://example.test/sprite.svg#icon"/>',
    '<rect class="box leak" x="40" width="20" height="20" style="fill: url(https://example.test/p.png); stroke-width: 3"',
    ' onclick="window.__svgRan = 3" filter="url(https://example.test/f.svg#x)"/>',
    '<text x="10" y="60">正文</text>',
    '</svg>',
  ].join('\n');
  const markdown = await reply(page, fence('svg', svg));
  const picture = markdown.getByRole('img', { name: 'SVG 图' });
  await expect(picture.locator('text').last()).toHaveText('正文');
  const found = await picture.evaluate(host => {
    const root = host.shadowRoot!;
    const all = [...root.querySelectorAll('*')];
    const box = root.querySelector('rect.box') as SVGRectElement;
    const uses = [...root.querySelectorAll('use')];
    // The first sheet is the pictures' own defaults; the rest is this picture's <style>.
    const rules = root.adoptedStyleSheets.slice(1).flatMap(sheet => [...sheet.cssRules].map(rule => rule.cssText));
    return {
      script: root.querySelectorAll('script').length,
      foreign: all.filter(node => node.localName.toLowerCase() === 'foreignobject').length,
      foreignText: root.textContent?.includes('外来内容'),
      events: all.flatMap(node => [...node.attributes].map(attribute => attribute.name)).filter(name => name.startsWith('on')),
      link: root.querySelector('a')?.getAttributeNames(),
      image: root.querySelector('image')?.getAttributeNames(),
      uses: uses.map(use => use.getAttribute('href') ?? use.getAttribute('xlink:href')),
      boxStyle: [box.style.fill, box.style.strokeWidth],
      boxFilter: box.getAttribute('filter'),
      boxFill: getComputedStyle(box).fill,
      boxStroke: getComputedStyle(box).stroke,
      rules: rules.join('\n'),
      hostPosition: getComputedStyle(host).position,
    };
  });
  expect(found.script).toBe(0);
  expect(found.foreign).toBe(0);
  expect(found.foreignText).toBe(false);
  expect(found.events).toEqual([]);
  expect(found.link).not.toContain('href');
  expect(found.image).not.toContain('href');
  expect(found.uses).toEqual(['#cell', null]);
  // The style attribute keeps what refers to nothing outside; its sheet's fragment gradient still paints the box.
  expect(found.boxStyle).toEqual(['', '3']);
  expect(found.boxFilter).toBeNull();
  expect(found.boxFill).toBe('url("#g")');
  expect(found.boxStroke).toBe('rgb(4, 5, 6)');
  expect(found.rules).not.toContain('example.test');
  expect(found.rules).toContain('.box { fill: url("#g"); }');
  expect(found.rules).not.toContain(':host');
  expect(found.hostPosition).not.toBe('fixed');
  expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();
  await picture.locator('rect.box').click();
  expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();
});

test('an SVG without colours of its own draws in the theme\'s text colour, light and dark', async ({ page }) => {
  const svg = '<svg viewBox="0 0 160 40"><style>.dot { fill: #16644b; }</style>'
    + '<rect x="1" y="1" width="158" height="38" style="fill: none; stroke: currentColor"/>'
    + '<text x="12" y="25">深浅都可见</text><circle class="dot" cx="140" cy="20" r="6"/></svg>';
  const scripts: string[] = [];
  page.on('request', request => { if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname); });
  // Its <style> and style attribute apply through the CSSOM: the page's CSP (style-src 'self') refuses them as markup.
  const markdown = await reply(page, `主题：\n\n${fence('svg', svg)}`);
  const picture = markdown.getByRole('img', { name: 'SVG 图' });
  const colours = () => picture.evaluate(host => {
    const root = host.shadowRoot!;
    return [getComputedStyle(root.querySelector('text')!).fill, getComputedStyle(root.querySelector('rect')!).stroke,
      getComputedStyle(root.querySelector('circle')!).fill];
  });
  await expect(picture.locator('text')).toHaveText('深浅都可见');
  const light = await textColour(page);
  expect(await colours()).toEqual([light, light, 'rgb(22, 100, 75)']);

  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const dark = await textColour(page);
  expect(dark).not.toBe(light);
  await expect.poll(colours).toEqual([dark, dark, 'rgb(22, 100, 75)']);
  // The text reads against the frame: its colour is the theme's text colour, not the frame's background.
  const background = await markdown.locator('.session-diagram-frame').evaluate(node => getComputedStyle(node).backgroundColor);
  expect(background).not.toBe(dark);
  // The sanitiser is a chunk of its own; mermaid's is not loaded for a reply without a mermaid fence.
  expect(scripts.some(path => /\/svg-sanitize-[^/]+\.js$/.test(path))).toBe(true);
  expect(scripts.filter(path => /mermaid/.test(path))).toEqual([]);
});

test('源代码 in the card\'s head swaps the picture for its code under the same head and back; a wide picture shrinks, then scrolls sideways', async ({ page }) => {
  const small = '<svg viewBox="0 0 120 30"><text x="4" y="20">小图</text></svg>';
  const wide = '<svg width="2400" height="200"><rect width="2400" height="200" fill="#ddd"/><text x="10" y="100">宽图</text></svg>';
  const markdown = await reply(page, [fence('svg', small), '', fence('SVG', wide)].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams).toHaveCount(2);
  const first = diagrams.first();
  await expect(first.getByRole('img', { name: 'SVG 图' }).locator('text')).toHaveText('小图');
  await checkCard(first, 'svg', small);
  await expect(first.getByRole('img', { name: 'SVG 图' }).locator('text')).toHaveText('小图');
  // The head names the diagram's language however the fence spells it.
  await cardHead(diagrams.last(), 'svg');

  // The small one keeps its own width; the wide one is held to 60% of it and the box around it scrolls.
  const host = diagrams.last().getByRole('img', { name: 'SVG 图' });
  await expect(host.locator('text')).toHaveText('宽图');
  const sizes = await host.evaluate(node => {
    const svg = node.shadowRoot!.querySelector('svg')!;
    // The box around the picture (its zoom button between them).
    const box = node.closest('.svg-picture')!;
    return { svg: svg.getBoundingClientRect().width, host: box.clientWidth, scroll: box.scrollWidth, viewBox: svg.getAttribute('viewBox') };
  });
  expect(sizes.viewBox).toBe('0 0 2400 200');
  expect(sizes.svg).toBe(1440);
  expect(sizes.host).toBeLessThan(1440);
  expect(sizes.scroll).toBeGreaterThan(sizes.host);
  const column = await markdown.boundingBox();
  const frame = await diagrams.last().locator('.session-diagram-frame').boundingBox();
  expect(frame!.width).toBeLessThanOrEqual(column!.width + 0.5);
  expect(await first.getByRole('img').evaluate(node => node.shadowRoot!.querySelector('svg')!.getBoundingClientRect().width)).toBe(120);
});

test('an SVG over 200 KB or not well-formed stays a code card: its head, one line of reason, the code', async ({ page }) => {
  // 70,000 three-byte characters: within the reply's Markdown limit, over the picture's.
  const huge = `<svg viewBox="0 0 10 10"><text>${'图'.repeat(70_000)}</text></svg>`;
  const broken = '<svg viewBox="0 0 10 10"><rect width="10" height="10"></svg>';
  const markdown = await reply(page, [fence('svg', huge), '', fence('svg', broken)].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams.first().getByRole('status')).toHaveText('SVG 超过 200 KB，显示源码。');
  await expect(diagrams.last().getByRole('status')).toHaveText('SVG 无法解析，显示源码。');
  await expect(markdown.getByRole('img')).toHaveCount(0);
  await expect(markdown.locator('.session-code')).toHaveCount(2);
  await expect(diagrams.last().locator('pre')).toHaveText(`${broken}\n`);
  // One card: the head (its language and 复制), the reason under it, then the code; no picture to switch to or save.
  const head = await cardHead(diagrams.last(), 'svg');
  await expect(head.getByRole('button')).toHaveText(['复制']);
  const [headBox, reason, code] = await Promise.all([head.boundingBox(), diagrams.last().getByRole('status').boundingBox(),
    diagrams.last().locator('pre').boundingBox()]);
  expect(reason!.y).toBeGreaterThanOrEqual(headBox!.y + headBox!.height);
  expect(code!.y).toBeGreaterThanOrEqual(reason!.y + reason!.height);
  await expect(markdown.getByRole('button', { name: '源代码' })).toHaveCount(0);
  await expect(download(markdown)).toHaveCount(0);
});

test('a mermaid fence becomes a picture in the theme\'s colours; a broken one stays code with mermaid\'s reason', async ({ page }) => {
  const flow = 'graph TD\n  A[开始] --> B{检查}\n  B -->|通过| C[发布]';
  const markdown = await reply(page, [fence('mermaid', flow), '', fence('mermaid', 'graph TD\n  A -->')].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  const picture = diagrams.first().getByRole('img');
  await expect(picture.locator('svg')).toBeVisible({ timeout: 15_000 });
  await expect(picture.locator('text').filter({ hasText: '开始' })).toHaveCount(1);
  await expect(picture.locator('text').filter({ hasText: '发布' })).toHaveCount(1);
  expect(await picture.evaluate(host => host.shadowRoot!.querySelectorAll('foreignObject, script').length)).toBe(0);
  const node = picture.locator('.node rect, .node path, .node polygon').first();
  const lightFill = await node.evaluate(element => getComputedStyle(element).fill);

  const failure = diagrams.last();
  await expect(failure.getByRole('status')).toContainText('mermaid 渲染失败：');
  await expect(failure.locator('pre')).toHaveText('graph TD\n  A -->\n');
  await expect((await cardHead(failure, 'mermaid')).getByRole('button')).toHaveText(['复制']);

  await checkCard(diagrams.first(), 'mermaid', flow);

  // mermaid draws its own colours: a theme change redraws it in the dark theme's.
  await chooseTheme(page, '深色');
  await expect.poll(() => picture.locator('.node rect, .node path, .node polygon').first()
    .evaluate(element => getComputedStyle(element).fill)).not.toBe(lightFill);
});

test('elkjs is not shipped: a diagram asking for the ELK layout stays code with 不支持 ELK 布局; dagre still draws', async ({ page }) => {
  // elkjs's own code names its Java packages; mermaid's ELK renderer, which stays, does not.
  const scripts: string[] = [];
  page.on('response', async response => {
    if (response.request().resourceType() === 'script') scripts.push(await response.text().catch(() => ''));
  });
  const elk = ['---', 'config:', '  layout: elk', '---', 'flowchart TD', '  A[甲] --> B[乙]'].join('\n');
  const markdown = await reply(page, [fence('mermaid', elk), '', fence('mermaid', 'flowchart TD\n  C[丙] --> D[丁]')].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams.first().getByRole('status')).toHaveText('mermaid 渲染失败：不支持 ELK 布局', { timeout: 15_000 });
  await expect(diagrams.first().locator('pre')).toHaveText(`${elk}\n`);
  await expect(diagrams.first().getByRole('img')).toHaveCount(0);
  await expect(diagrams.last().getByRole('img').locator('text').filter({ hasText: '丁' })).toHaveCount(1, { timeout: 15_000 });
  expect(scripts.length).toBeGreaterThan(0);
  expect(scripts.filter(text => text.includes('org.eclipse.elk'))).toEqual([]);
});

test('「SVG」 saves the picture as shown: image.svg for an svg fence, mermaid-diagram.svg for a mermaid one', async ({ page }) => {
  const svg = '<svg viewBox="0 0 120 30" onload="window.__svgRan = 1"><style>.mark { fill: #16644b; }</style>'
    + '<script>window.__svgRan = 2</script><text class="mark" x="4" y="20" style="font-size: 12px">下载图</text></svg>';
  const flow = 'graph LR\n  A[甲] --> B[乙]';
  const markdown = await reply(page, [fence('svg', svg), '', fence('mermaid', flow)].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams.first().getByRole('img').locator('text')).toHaveText('下载图');
  const saved = async (card: Locator) => {
    const [file] = await Promise.all([page.waitForEvent('download'), download(card).click()]);
    return { name: file.suggestedFilename(), text: readFileSync(await file.path(), 'utf8') };
  };
  /** Whether the text is an SVG document a browser opens as an image, and what it says. */
  const read = (text: string) => page.evaluate(source => {
    const document = new DOMParser().parseFromString(source, 'image/svg+xml');
    return { wellFormed: !document.getElementsByTagName('parsererror').length && document.documentElement.localName === 'svg'
      && document.documentElement.namespaceURI === 'http://www.w3.org/2000/svg', text: document.documentElement.textContent };
  }, text);

  const picture = await saved(diagrams.first());
  expect(picture.name).toBe('image.svg');
  const file = await read(picture.text);
  expect(file.wellFormed).toBe(true);
  expect(file.text).toContain('下载图');
  // The picture as the page shows it: its rules and style attribute kept, its script and event attributes not.
  expect(picture.text).toMatch(/<style>\.mark \{ fill: [^}]+\}<\/style>/);
  expect(picture.text).toContain('style="font-size: 12px;"');
  expect(picture.text).not.toContain('__svgRan');
  expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();

  await expect(diagrams.last().getByRole('img').locator('text').filter({ hasText: '乙' })).toHaveCount(1, { timeout: 15_000 });
  const chart = await saved(diagrams.last());
  expect(chart.name).toBe('mermaid-diagram.svg');
  const drawn = await read(chart.text);
  expect(drawn.wellFormed).toBe(true);
  expect(drawn.text).toContain('乙');
  // mermaid's own sheet goes with it, so the file draws in the colours it has on the page.
  expect(chart.text).toContain('<style>');
});

test('while the reply streams a diagram fence is its code, 预览 disabled until the reply ends', async ({ page, request }) => {
  await reply(page, '先看结构。');
  await page.getByLabel('消息', { exact: true }).fill('画一张图');
  await page.getByLabel('消息', { exact: true }).press('Enter');
  const streaming = page.locator('article[data-streaming]');
  await expect(streaming).toContainText('流式');
  const svg = '<svg viewBox="0 0 120 30"><text x="4" y="20">流式图</text></svg>';
  await emit(request, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `\n\n${fence('svg', svg)}\n` } });
  const card = streaming.locator('.session-diagram');
  const head = await cardHead(card, 'svg');
  await expect(head.getByRole('button')).toHaveText(['预览', '复制']);
  const toggle = head.getByRole('button', { name: '预览', exact: true });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute('title', '流式输出完成后可预览');
  await expect(card.getByRole('img')).toHaveCount(0);
  await expect(card.locator('pre')).toHaveText(`${svg}\n`);

  const text = `流式\n\n${fence('svg', svg)}\n`;
  // The host's history holds the turn once it ended: the read at its end shows it (a read is the truth, as in pi-web).
  await history(page, [['画图', '先看结构。'], ['画一张图', text]]);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', reply: { role: 'assistant', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  await expect(streaming).toHaveCount(0);
  const settled = page.getByRole('region', { name: '会话历史' }).locator('.session-diagram').last();
  await expect(settled.getByRole('img', { name: 'SVG 图' }).locator('text')).toHaveText('流式图');
  await expect(settled.getByRole('button', { name: '源代码', exact: true })).toBeEnabled();
});

const cardSvg = '<svg viewBox="0 0 420 120"><rect x="10" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/>'
  + '<text x="70" y="55" text-anchor="middle">AIHub</text><path d="M130 50 H 280" stroke="currentColor"/>'
  + '<rect x="290" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/><text x="350" y="55" text-anchor="middle">主机</text></svg>';
const cards = ['结构如下：', '', fence('svg', cardSvg), '', '流程：', '', fence('mermaid', 'graph LR\n  A[提交] --> B[集成分支] --> C[可发版]'), '', '坏的：', '', fence('mermaid', 'graph TD\n  A -->')].join('\n');

/** Both pictures' cards checked at the page's width, with screenshots of the pictures, of the code and of a failure. */
async function checkWidth(page: Page, shot: (name: string) => string) {
  const markdown = await reply(page, cards);
  const diagrams = markdown.locator('.session-diagram');
  await expect(markdown.getByRole('img')).toHaveCount(2, { timeout: 15_000 });
  const thread = page.getByRole('region', { name: '会话历史' });
  await page.mouse.move(1, 1);
  await thread.screenshot({ path: shot('pictures') });
  for (const [index, language] of [[0, 'svg'], [1, 'mermaid']] as const) {
    const card = diagrams.nth(index);
    const head = await cardHead(card, language);
    // Inside the column, the head on one line with its buttons the size of the code card's 复制, on a phone too.
    expect((await card.boundingBox())!.width).toBeLessThanOrEqual((await markdown.boundingBox())!.width + 0.5);
    expect((await head.boundingBox())!.height).toBeLessThan(40);
    const copy = (await markdown.locator('.session-diagram').last().getByRole('button', { name: '复制' }).boundingBox())!;
    for (const box of await Promise.all((await head.getByRole('button').all()).map(button => button.boundingBox()))) {
      expect(Math.abs(box!.height - copy.height)).toBeLessThanOrEqual(0.5);
    }
  }
  await checkCard(diagrams.first(), 'svg', cardSvg);
  await diagrams.first().getByRole('button', { name: '源代码', exact: true }).click();
  await page.mouse.move(1, 1);
  await thread.screenshot({ path: shot('source') });
  await diagrams.first().getByRole('button', { name: '预览', exact: true }).click();
  await cardHead(diagrams.last(), 'mermaid');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test('desktop 1280: the head over each picture, the code under the same head', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await checkWidth(page, name => info.outputPath(`diagram-head-1280-${name}.png`));
});

test.describe('phone 390', () => {
  test.use({
    viewport: { width: 390, height: 1400 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
  });
  test('phone 390: the head over each picture, the code under the same head', async ({ page }, info) => {
    await checkWidth(page, name => info.outputPath(`diagram-head-390-${name}.png`));
  });
});

test('a reply\'s pictures as they show in the session, light and dark', async ({ page }, testInfo) => {
  const svg = ['<svg viewBox="0 0 420 120">',
    '<rect x="10" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/>',
    '<text x="70" y="55" text-anchor="middle">AIHub</text>',
    '<path d="M130 50 H 280" stroke="currentColor" marker-end="url(#arrow)"/>',
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" orient="auto">',
    '<path d="M0 0 L10 5 L0 10 z"/></marker></defs>',
    '<rect x="290" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/>',
    '<text x="350" y="55" text-anchor="middle">主机</text></svg>'].join('\n');
  const flow = 'sequenceDiagram\n  本机->>主机: 提交\n  主机-->>AIHub: 同步';
  const markdown = await reply(page, ['结构如下：', '', fence('svg', svg), '', '时序：', '', fence('mermaid', flow)].join('\n'));
  await expect(markdown.getByRole('img')).toHaveCount(2, { timeout: 15_000 });
  await expect(markdown.getByRole('img').last().locator('text').filter({ hasText: '同步' })).toHaveCount(1);
  const thread = page.getByRole('region', { name: '会话历史' });
  await thread.screenshot({ path: testInfo.outputPath('session-light.png') });
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => markdown.getByRole('img').first().locator('text').first()
    .evaluate(element => getComputedStyle(element).fill)).toBe(await textColour(page));
  await page.waitForTimeout(300);
  await thread.screenshot({ path: testInfo.outputPath('session-dark.png') });
});
