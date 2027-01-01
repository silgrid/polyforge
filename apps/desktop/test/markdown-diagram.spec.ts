// carries: packages/ui/src/kit/MarkdownDiagram.tsx, packages/ui/src/kit/diagram-stream.ts, packages/ui/src/kit/svg-sanitize.ts, packages/ui/src/kit/visual-sanitize.ts, packages/ui/src/kit/mermaid-render.ts, apps/desktop/src/renderer/elk-unsupported.ts, packages/ui/src/kit/markdown-diagram.css, packages/ui/src/kit/SafeSessionMarkdown.tsx, apps/desktop/src/renderer/ThemeMenu.tsx
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { chooseTheme } from './theme-mist-fixture.ts';
import { flowVisual, skillVisualExamples, wideTableVisual } from './visual-fixtures.ts';

const compareVisual = `<style>
.cmp{container-type:inline-size;font-size:13px;line-height:1.45}
.cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.card{padding:10px 12px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--surface)}
.card.pick{border-color:var(--blue);background:var(--blue-bg)}
.card h4{margin:0 0 4px;font-size:14px}.card p{margin:0;color:var(--muted);font-size:12px}
@container (max-width:420px){.cols{grid-template-columns:minmax(0,1fr)}}
</style><div class="cmp"><div class="cols">
  <div class="card"><h4>纯 SVG</h4><p>沿用矢量代码</p></div>
  <div class="card pick"><h4>网页片段 visual</h4><p>自动换行与主题跟随</p></div>
  <div class="card"><h4>独立小窗</h4><p>需额外隔离源</p></div>
</div></div>`;

const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const hostileVisual = `<style>:host{position:fixed;inset:0;background:red}.leak{background:url(https://example.test/bg.png)}.pin{position:fixed;inset:0;z-index:99999;padding:6px;background:var(--red-bg);color:var(--red)}</style>
<script>window.__visualRan=1</script>
<div class="pin leak" onclick="window.__visualRan=2" style="background-image:url(https://example.test/i.png);padding-left:12px">受限块</div>
<div popover="auto">浮层</div><dialog open>弹窗</dialog>
<form action="https://example.test/p"><input><textarea>y</textarea><select><option>z</option></select><button>提交</button></form>
<iframe src="https://example.test/f" srcdoc="<script>parent.__visualRan=3</script>"></iframe>
<a href="https://example.test/n">链接</a><img src="https://example.test/x.png" onerror="window.__visualRan=4">
<img src="${tinyPng}" width="16" height="16"><video src="https://example.test/v.mp4"></video><canvas></canvas>
<svg viewBox="0 0 20 20" onload="window.__visualRan=5"><foreignObject width="20" height="20"><div>外来</div></foreignObject><rect width="20" height="20" fill="var(--chart-1)"/></svg>`;

const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');

const historyRoute = /\/api\/sessions\/seed-pi(?:\/context)?\?/;
async function history(page: Page, turns: [string, string][]) {
  await page.unroute(historyRoute);
  await page.route(historyRoute, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: turns.flatMap(([prompt, answer]) => [{ role: 'user', content: prompt }, { role: 'assistant', content: answer }]),
    entryIds: turns.flatMap((_, i) => [`u${i}`, `a${i}`]), hasMore: false,
  } } }));
}

async function reply(page: Page, text: string) {
  await history(page, [['画图', text]]);
  await signIn(page);
  const session = page.getByRole('button', { name: 'Pi 历史 Pi', exact: true });
  const navigation = page.getByRole('button', { name: '会话导航', exact: true });
  await expect(session.or(navigation).first()).toBeVisible();
  if (!(await session.isVisible())) await navigation.click();
  await session.click();
  return page.getByRole('region', { name: '会话历史' }).locator('.session-markdown');
}

const download = (card: Locator) => card.getByRole('button', { name: '下载文件 (SVG)', exact: true });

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
  const background = await markdown.locator('.session-diagram-frame').evaluate(node => getComputedStyle(node).backgroundColor);
  expect(background).not.toBe(dark);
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
  await cardHead(diagrams.last(), 'svg');

  const host = diagrams.last().getByRole('img', { name: 'SVG 图' });
  await expect(host.locator('text')).toHaveText('宽图');
  const sizes = await host.evaluate(node => {
    const svg = node.shadowRoot!.querySelector('svg')!;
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
  const huge = `<svg viewBox="0 0 10 10"><text>${'图'.repeat(70_000)}</text></svg>`;
  const broken = '<svg viewBox="0 0 10 10"><rect width="10" height="10"></svg>';
  const markdown = await reply(page, [fence('svg', huge), '', fence('svg', broken)].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams.first().getByRole('status')).toHaveText('SVG 超过 200 KB，显示源码。');
  await expect(diagrams.last().getByRole('status')).toHaveText('SVG 无法解析，显示源码。');
  await expect(markdown.getByRole('img')).toHaveCount(0);
  await expect(markdown.locator('.session-code')).toHaveCount(2);
  await expect(diagrams.last().locator('pre')).toHaveText(`${broken}\n`);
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

  const thread = page.locator('.session-thread');
  await thread.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await thread.evaluate(element => { element.scrollTop = 0; });
  await checkCard(diagrams.first(), 'mermaid', flow);

  await chooseTheme(page, '深色');
  await expect.poll(() => picture.locator('.node rect, .node path, .node polygon').first()
    .evaluate(element => getComputedStyle(element).fill)).not.toBe(lightFill);
});

test('elkjs is not shipped: a diagram asking for the ELK layout stays code with 不支持 ELK 布局; dagre still draws', async ({ page }) => {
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
  expect(chart.text).toContain('<style>');
});

test('streaming diagrams show 正在画图… while open, draw once their fence closes, and settle without redraw or flash', async ({ page, request }) => {
  await reply(page, '先看结构。');
  await page.getByLabel('消息', { exact: true }).fill('画三张图');
  await page.getByLabel('消息', { exact: true }).press('Enter');
  const streaming = page.locator('article[data-streaming]');
  await expect(streaming).toContainText('流式');

  const visual = '<div class="v">流式卡片</div>';
  const svg = '<svg viewBox="0 0 120 30"><text x="4" y="20">流式图</text></svg>';
  const flow = 'graph LR\n  A[甲] --> B[乙]';

  const openChunk = '\n\n```visual\n<div class="v">流式';
  await emit(request, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: openChunk } });
  const pendingVisual = streaming.locator('.session-diagram[data-language="visual"]');
  await expect(pendingVisual.getByRole('status')).toHaveText('正在画图…');
  await expect(pendingVisual.locator('pre')).toHaveCount(0);
  await expect(pendingVisual.locator('.visual-picture-host')).toHaveCount(0);

  const closeAll = `卡片</div>\n\`\`\`\n\n${fence('svg', svg)}\n\n${fence('mermaid', flow)}\n\n继续说明`;
  await emit(request, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: closeAll } });

  const visualHost = streaming.locator('.session-diagram[data-language="visual"] .visual-picture-host');
  const svgHost = streaming.locator('.session-diagram[data-language="svg"] .svg-picture-host');
  const mermaidHost = streaming.locator('.session-diagram[data-language="mermaid"] .svg-picture-host');
  await expect(visualHost).toBeVisible();
  await expect(svgHost.locator('text')).toHaveText('流式图');
  await expect(mermaidHost.locator('text').filter({ hasText: '乙' })).toHaveCount(1, { timeout: 15_000 });

  await Promise.all([
    visualHost.evaluate(el => { (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp = 1; }),
    svgHost.evaluate(el => { (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp = 2; }),
    mermaidHost.evaluate(el => { (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp = 3; }),
  ]);

  const tail = '，后面还有更多正文。';
  await emit(request, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: tail } });
  await expect(streaming).toContainText('后面还有更多正文');
  expect(await visualHost.evaluate(el => (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp)).toBe(1);
  expect(await svgHost.evaluate(el => (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp)).toBe(2);
  expect(await mermaidHost.evaluate(el => (el.shadowRoot as ShadowRoot & { __stamp?: number }).__stamp)).toBe(3);

  await page.evaluate(() => {
    const seen = window as unknown as { __pendingSeen: number; __pendingStop?: () => void };
    seen.__pendingSeen = 0;
    const thread = document.querySelector('[aria-label="会话历史"]')!;
    const observer = new MutationObserver(() => {
      if (thread.querySelector('.session-diagram-pending')) seen.__pendingSeen++;
    });
    observer.observe(thread, { childList: true, subtree: true });
    seen.__pendingStop = () => observer.disconnect();
  });

  const full = `流式${openChunk}${closeAll}${tail}`;
  await history(page, [['画图', '先看结构。'], ['画三张图', full]]);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', reply: { role: 'assistant', content: [{ type: 'text', text: full }] } } })).ok()).toBe(true);
  await expect(streaming).toHaveCount(0);

  const settled = page.getByRole('region', { name: '会话历史' }).locator('.session-markdown').last();
  await expect(settled.locator('.session-diagram[data-language="visual"] .visual-picture-host')).toBeVisible();
  await expect(settled.locator('.session-diagram[data-language="svg"] .svg-picture-host text')).toHaveText('流式图');
  await expect(settled.locator('.session-diagram[data-language="mermaid"] .svg-picture-host text').filter({ hasText: '乙' })).toHaveCount(1);
  const pendingSeen = await page.evaluate(() => {
    const seen = window as unknown as { __pendingSeen: number; __pendingStop?: () => void };
    seen.__pendingStop?.();
    return seen.__pendingSeen;
  });
  expect(pendingSeen).toBe(0);
});

const cardSvg = '<svg viewBox="0 0 420 120"><rect x="10" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/>'
  + '<text x="70" y="55" text-anchor="middle">AIHub</text><path d="M130 50 H 280" stroke="currentColor"/>'
  + '<rect x="290" y="20" width="120" height="60" rx="8" fill="none" stroke="currentColor"/><text x="350" y="55" text-anchor="middle">主机</text></svg>';
const cards = ['结构如下：', '', fence('svg', cardSvg), '', '流程：', '', fence('mermaid', 'graph LR\n  A[提交] --> B[集成分支] --> C[可发版]'), '', '坏的：', '', fence('mermaid', 'graph TD\n  A -->')].join('\n');

test('a visual fence renders frameless, follows light/dark/mist themes, keeps SVG arrows/gradients, details and wide-table scroll, and toggles source', async ({ page }) => {
  const [, barVisual] = skillVisualExamples();
  const four = [
    '流程：', '', fence('visual', flowVisual), '',
    '方案对比：', '', fence('visual', compareVisual), '',
    '接口耗时：', '', fence('visual', barVisual!), '',
    '明细：', '', fence('visual', wideTableVisual),
  ].join('\n');
  const markdown = await reply(page, four);
  const visuals = markdown.locator('.session-diagram[data-language="visual"]');
  await expect(visuals).toHaveCount(4);
  const first = visuals.nth(0);
  await expect(first.locator('.visual-picture-host')).toBeVisible();
  await expect(first.locator('.session-code-head')).toHaveCount(0);
  await expect(first.locator('.visual-picture-host')).not.toHaveAttribute('role', 'img');
  await expect(visuals.nth(1).getByRole('img')).toHaveCount(0);

  const flowInfo = await first.locator('.visual-picture-host').evaluate(host => {
    const root = host.shadowRoot!;
    return {
      text: root.textContent?.includes('写清范围与验收'),
      marker: root.querySelectorAll('marker').length,
      gradient: root.querySelectorAll('linearGradient').length,
      use: root.querySelectorAll('use').length,
      hasDetails: Boolean(root.querySelector('details')),
    };
  });
  expect(flowInfo).toEqual({ text: true, marker: 1, gradient: 1, use: 2, hasDetails: true });

  await first.locator('.visual-picture-host summary').click();
  await expect(first.locator('.visual-picture-host details')).toHaveAttribute('open', '');

  const tableScroll = await visuals.nth(3).locator('.visual-picture-host').evaluate(host => {
    const box = host.shadowRoot!.querySelector('.pf-visual-table')!;
    box.scrollLeft = 80;
    return { client: box.clientWidth, scroll: box.scrollWidth, left: box.scrollLeft };
  });
  expect(tableScroll.scroll).toBeGreaterThan(tableScroll.client);
  expect(tableScroll.left).toBeGreaterThan(0);

  const barColors = () => visuals.nth(2).locator('.visual-picture-host').evaluate(host => {
    const root = host.shadowRoot!;
    return {
      bar: getComputedStyle(root.querySelector('.b i')!).backgroundColor,
      text: getComputedStyle(root.querySelector('.c')!).color,
    };
  });
  const lightColors = await barColors();
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const darkColors = await barColors();
  expect(darkColors.bar).not.toBe(lightColors.bar);
  expect(darkColors.text).not.toBe(lightColors.text);

  await chooseTheme(page, '雾青');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'mist');
  const mistColors = await barColors();
  expect(mistColors.bar).not.toBe(darkColors.bar);
  expect(mistColors.bar).not.toBe(lightColors.bar);

  await first.locator('.visual-picture-host').click();
  await expect(page.getByRole('dialog', { name: '放大查看' })).toHaveCount(0);

  await page.mouse.move(1, 1);
  const actions = first.locator('.visual-picture-actions');
  await expect(actions).toHaveCSS('opacity', '0');
  await first.locator('.visual-picture').hover();
  await expect(actions).toHaveCSS('opacity', '1');
  await actions.getByRole('button', { name: '源代码', exact: true }).click();
  await expect(first.locator('.session-code')).toHaveCount(1);
  await expect(first.locator('.session-code-head').getByRole('button')).toHaveText(['预览', '复制']);
  await first.getByRole('button', { name: '预览', exact: true }).click();
  await expect(first.locator('.visual-picture-host')).toBeVisible();
});

test('SKILL.md visual examples fit cleanly inside their own boxes at desktop and 360px widths', async ({ page }) => {
  const examples = skillVisualExamples();
  expect(examples).toHaveLength(2);
  const checkBounds = async (markdown: Locator) => {
    const hosts = markdown.locator('.session-diagram[data-language="visual"] .visual-picture-host');
    await expect(hosts).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      const bounds = await hosts.nth(i).evaluate(host => {
        const root = host.shadowRoot!;
        const box = host.getBoundingClientRect();
        const overX = [...root.querySelectorAll('*')].some(el => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && (rect.left < box.left - 0.5 || rect.right > box.right + 0.5);
        });
        const plot = root.querySelector('.p');
        const plotRect = plot?.getBoundingClientRect();
        const overPlot = plot && plotRect
          ? [...plot.querySelectorAll('*')].some(el => {
            const rect = el.getBoundingClientRect();
            return rect.height > 0 && (rect.top < plotRect.top - 0.5 || rect.bottom > plotRect.bottom + 0.5);
          })
          : false;
        const labels = [...root.querySelectorAll('.l > span')].map(el => el.getBoundingClientRect());
        const overlap = labels.some((rect, idx) => idx > 0 && rect.left < labels[idx - 1]!.right - 0.5);
        return { overX, overPlot, overlap };
      });
      expect(bounds, `example ${i}`).toEqual({ overX: false, overPlot: false, overlap: false });
    }
  };
  const markdown = await reply(page, examples.map(code => fence('visual', code)).join('\n\n'));
  await checkBounds(markdown);
  await page.setViewportSize({ width: 360, height: 900 });
  await checkBounds(markdown);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('a hostile visual fragment runs no script, makes no external request, drops forms/popovers/dialog, and traps fixed positioning', async ({ page }) => {
  const external: string[] = [];
  page.on('request', req => {
    if (req.url().includes('example.test')) external.push(req.url());
  });
  const markdown = await reply(page, fence('visual', hostileVisual));
  const host = markdown.locator('.session-diagram[data-language="visual"] .visual-picture-host');
  await expect(host).toBeVisible();
  const audit = await host.evaluate(node => {
    const root = node.shadowRoot!;
    const all = [...root.querySelectorAll('*')];
    const pin = root.querySelector('.pin') as HTMLElement;
    const pinBox = pin.getBoundingClientRect();
    const hostBox = node.getBoundingClientRect();
    const rules = root.adoptedStyleSheets.slice(1).flatMap(sheet => [...sheet.cssRules].map(rule => rule.cssText)).join('\n');
    return {
      forbidden: all.map(el => el.localName.toLowerCase()).filter(tag =>
        ['script', 'iframe', 'form', 'input', 'textarea', 'select', 'button', 'dialog', 'video', 'audio', 'canvas', 'foreignobject'].includes(tag)),
      events: all.flatMap(el => [...el.attributes].map(attr => attr.name.toLowerCase())).filter(name => name.startsWith('on')),
      popovers: all.filter(el => el.hasAttribute('popover')).length,
      hrefs: [...root.querySelectorAll('a')].map(el => el.getAttribute('href')),
      imgs: [...root.querySelectorAll('img')].map(el => el.getAttribute('src')),
      pinInlineBg: pin.style.backgroundImage,
      pinInlinePad: pin.style.paddingLeft,
      pinInside: pinBox.top >= hostBox.top - 1 && pinBox.bottom <= hostBox.bottom + 1
        && pinBox.left >= hostBox.left - 1 && pinBox.right <= hostBox.right + 1,
      rules,
      hostPosition: getComputedStyle(node).position,
    };
  });
  expect(external).toEqual([]);
  expect(audit.forbidden).toEqual([]);
  expect(audit.events).toEqual([]);
  expect(audit.popovers).toBe(0);
  expect(audit.hrefs).toEqual([null]);
  expect(audit.imgs.length).toBe(1);
  expect(audit.imgs[0]).toMatch(/^data:image\/png;base64,/);
  expect(audit.pinInlineBg).toBe('');
  expect(audit.pinInlinePad).toBe('12px');
  expect(audit.pinInside).toBe(true);
  expect(audit.rules).not.toContain(':host');
  expect(audit.rules).not.toContain('example.test');
  expect(audit.hostPosition).not.toBe('fixed');
  expect(await page.evaluate(() => (window as Window & { __visualRan?: number }).__visualRan)).toBeUndefined();
});

test('a visual over 200 KB or empty after sanitization stays a code card with its reason', async ({ page }) => {
  const huge = `<div>${'图'.repeat(70_000)}</div>`;
  const emptyAfter = '<style>.a{color:red}</style><script>window.__visualRan = 9</script><form><button>送出</button></form><dialog>弹窗</dialog><img src="https://example.test/x.png">';
  const markdown = await reply(page, [fence('visual', huge), '', fence('visual', emptyAfter)].join('\n'));
  const diagrams = markdown.locator('.session-diagram[data-language="visual"]');
  await expect(diagrams.first().getByRole('status')).toHaveText('图表超过 200 KB，显示源码。');
  await expect(diagrams.last().getByRole('status')).toHaveText('图表净化后没有可显示的内容，显示源码。');
  await expect(markdown.locator('.visual-picture-host')).toHaveCount(0);
  await expect(diagrams.last().locator('pre')).toHaveText(`${emptyAfter}\n`);
  await expect(diagrams.last().locator('.session-code-head').getByRole('button')).toHaveText(['复制']);
});

test.describe('phone 390', () => {
  test.use({
    viewport: { width: 390, height: 1400 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
  });
  test('phone 390: visual cards stack vertically, wide table scrolls in its own box, actions stay visible below', async ({ page }) => {
    const [, barVisual] = skillVisualExamples();
    const four = [fence('visual', flowVisual), '', fence('visual', compareVisual), '', fence('visual', barVisual!), '', fence('visual', wideTableVisual)].join('\n');
    const markdown = await reply(page, four);
    const visuals = markdown.locator('.session-diagram[data-language="visual"]');
    await expect(visuals).toHaveCount(4);
    await expect(visuals.nth(1).locator('.visual-picture-host')).toBeVisible();

    const stacked = await visuals.nth(1).locator('.visual-picture-host').evaluate(host => {
      const boxes = [...host.shadowRoot!.querySelectorAll('.card')].map(el => el.getBoundingClientRect());
      return boxes.map(({ x, y }) => ({ x: Math.round(x), y: Math.round(y) }));
    });
    expect(stacked.length).toBe(3);
    expect(stacked[1]!.x).toBe(stacked[0]!.x);
    expect(stacked[1]!.y).toBeGreaterThan(stacked[0]!.y);
    expect(stacked[2]!.y).toBeGreaterThan(stacked[1]!.y);

    const table = await visuals.nth(3).locator('.visual-picture-host').evaluate(host => {
      const box = host.shadowRoot!.querySelector('.pf-visual-table')!;
      return { client: box.clientWidth, scroll: box.scrollWidth };
    });
    expect(table.scroll).toBeGreaterThan(table.client);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const actions = visuals.nth(0).locator('.visual-picture-actions');
    await expect(actions).toHaveCSS('opacity', '1');
    const hostBox = (await visuals.nth(0).locator('.visual-picture-host').boundingBox())!;
    const actionsBox = (await actions.boundingBox())!;
    expect(actionsBox.y).toBeGreaterThanOrEqual(hostBox.y + hostBox.height - 1);
  });

  test('phone 390: the head over each picture, the code under the same head', async ({ page }, info) => {
    const markdown = await reply(page, cards);
    const diagrams = markdown.locator('.session-diagram');
    await expect(markdown.getByRole('img')).toHaveCount(2, { timeout: 15_000 });
    const thread = page.getByRole('region', { name: '会话历史' });
    await page.mouse.move(1, 1);
    await thread.screenshot({ path: info.outputPath('diagram-head-390-pictures.png') });
    for (const [index, language] of [[0, 'svg'], [1, 'mermaid']] as const) {
      const card = diagrams.nth(index);
      const head = await cardHead(card, language);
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
    await thread.screenshot({ path: info.outputPath('diagram-head-390-source.png') });
    await diagrams.first().getByRole('button', { name: '预览', exact: true }).click();
    await cardHead(diagrams.last(), 'mermaid');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
});
