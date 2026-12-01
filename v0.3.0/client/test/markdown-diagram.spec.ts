// carries: v0.3.0/client/src/renderer/MarkdownDiagram.tsx, v0.3.0/client/src/renderer/svg-sanitize.ts, v0.3.0/client/src/renderer/mermaid-render.ts, v0.3.0/client/src/renderer/elk-unsupported.ts, v0.3.0/client/src/renderer/markdown-diagram.css, v0.3.0/client/src/renderer/SafeSessionMarkdown.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// A settled reply's ```svg and ```mermaid fences are pictures: sanitised, inline, in the theme's colours, with 查看源码.

const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');

/** Opens the Pi history session with one assistant reply. */
async function reply(page: Page, text: string) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '画图' }, { role: 'assistant', content: text }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  return page.getByRole('region', { name: '会话历史' }).locator('.session-markdown');
}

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

  await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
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

test('查看源码 swaps the picture for its code card and back; a wide picture shrinks, then scrolls sideways', async ({ page }) => {
  const small = '<svg viewBox="0 0 120 30"><text x="4" y="20">小图</text></svg>';
  const wide = '<svg width="2400" height="200"><rect width="2400" height="200" fill="#ddd"/><text x="10" y="100">宽图</text></svg>';
  const markdown = await reply(page, [fence('svg', small), '', fence('SVG', wide)].join('\n'));
  const diagrams = markdown.locator('.session-diagram');
  await expect(diagrams).toHaveCount(2);
  const first = diagrams.first();
  await expect(first.getByRole('img', { name: 'SVG 图' }).locator('text')).toHaveText('小图');
  await first.getByRole('button', { name: '查看源码', exact: true }).click();
  await expect(first.getByRole('img')).toHaveCount(0);
  await expect(first.locator('.session-code-language')).toHaveText('svg');
  await expect(first.locator('pre')).toHaveText(`${small}\n`);
  await first.getByRole('button', { name: '查看图', exact: true }).click();
  await expect(first.getByRole('img', { name: 'SVG 图' }).locator('text')).toHaveText('小图');

  // The small one keeps its own width; the wide one is held to 60% of it and the box around it scrolls.
  const host = diagrams.last().getByRole('img', { name: 'SVG 图' });
  await expect(host.locator('text')).toHaveText('宽图');
  const sizes = await host.evaluate(node => {
    const svg = node.shadowRoot!.querySelector('svg')!;
    const box = node.parentElement!;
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

test('an SVG over 200 KB or not well-formed stays a code card under one line of reason', async ({ page }) => {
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
  await expect(markdown.getByRole('button', { name: '查看源码' })).toHaveCount(0);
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

  await diagrams.first().getByRole('button', { name: '查看源码', exact: true }).click();
  await expect(diagrams.first().locator('.session-code-language')).toHaveText('mermaid');
  await diagrams.first().getByRole('button', { name: '查看图', exact: true }).click();

  // mermaid draws its own colours: a theme change redraws it in the dark theme's.
  await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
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
  await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => markdown.getByRole('img').first().locator('text').first()
    .evaluate(element => getComputedStyle(element).fill)).toBe(await textColour(page));
  await page.waitForTimeout(300);
  await thread.screenshot({ path: testInfo.outputPath('session-dark.png') });
});
