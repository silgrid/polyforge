// A reply streaming while the simulated mobile path fails (run by hand as root, like drive.mjs): the host keeps streaming
// — text every 500 ms, one tool call on the way — through a blackhole, fades, a network switch or a frozen page, then
// settles. Afterwards the page's thread is read off the DOM and set against the host's history: messages duplicated,
// lost or out of order, a half reply left beside or instead of the whole one, a turn shown running after the host
// settled it, live tool cards. Prints one JSON line and leaves a screenshot at <shots>/<scenario>.png.
//   node drive-stream.mjs <scenario> <base> <shots>     scenario: stream-base | stream-bh10 | stream-bh20 | stream-bh60 |
//                                                       stream-fade | stream-newip | stream-freeze
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const [scenario, base, shots] = process.argv.slice(2);
const prefix = process.env.MOBILE_NET_PREFIX || 'pf-mobile-net';
const netSh = new URL('./net.sh', import.meta.url).pathname;
const net = (...args) => spawnSync('bash', [netSh, ...args], { stdio: 'inherit' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The host's own controls, from inside its namespace: they must not ride the failing path.
const local = base.replace('10.77.2.2', '127.0.0.1');
function host(path, data) {
  const args = ['netns', 'exec', `${prefix}-srv`, 'curl', '-sk', '--max-time', '10', `${local}/__conn/${path}`];
  if (data) args.push('-X', 'POST', '-H', 'content-type: application/json', '--data-binary', JSON.stringify(data));
  return new Promise(resolve => {
    const child = spawn('ip', args);
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve(null); } });
  });
}

const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const page = await context.newPage();
const t0 = Date.now();
const marks = [];
// In the page: each watch's `connected` frame (resumed or not) as the stream carries it, and where each history read
// came from (a stack), for finding why a view started over.
await page.addInitScript(() => {
  Error.stackTraceLimit = 60;
  const trace = window.__pfTrace = [];
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const path = new URL(url, location.href).pathname;
    if (/^\/api\/sessions\/[^/]+$/.test(path) && (init?.method ?? 'GET') === 'GET') {
      trace.push({ t: Date.now(), what: 'history read', stack: (new Error().stack ?? '').split('\n').slice(5, 40).join(' | ') });
    }
    const response = await original(input, init);
    if (path === '/api/stream') {
      const reader = response.clone().body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      (async () => {
        for (;;) {
          const { done, value } = await reader.read().catch(() => ({ done: true }));
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('');
            try {
              const parsed = JSON.parse(data);
              if (parsed.event?.type === 'connected') trace.push({ t: Date.now(), what: `connected resumed=${parsed.event.resumed} running=${parsed.event.isStreaming}` });
            } catch { /* not JSON */ }
          }
        }
      })();
    }
    return response;
  };
});
const requests = [];
// The page's watches (resumed from where they stood, or new) and its history reads, for the timeline.
page.on('request', request => {
  const path = new URL(request.url()).pathname;
  if (path.endsWith('/watch')) {
    let body = {};
    try { body = JSON.parse(request.postData() ?? '{}'); } catch { /* none */ }
    requests.push({ t: Date.now() - t0, what: body.epoch !== undefined ? `watch resume since ${body.since}` : 'watch new' });
  } else if (request.method() === 'GET' && /^\/api\/sessions\/[^/]+$/.test(path)) requests.push({ t: Date.now() - t0, what: 'history read' });
  else if (path === '/api/stream') requests.push({ t: Date.now() - t0, what: 'stream open' });
});
page.on('requestfailed', request => {
  const path = new URL(request.url()).pathname;
  if (path.endsWith('/watch') || path === '/api/stream' || /^\/api\/sessions\/[^/]+$/.test(path)) requests.push({ t: Date.now() - t0, what: `failed ${path.split('/').at(-1)} ${request.failure()?.errorText}` });
});
const { id } = await host('session', { name: `流式 ${scenario}` });
await page.goto(`${base}/app/`);
await page.getByRole('button', { name: '设置主机', exact: true }).click();
await page.getByLabel('主机密码').fill('conn-fixture-secret');
await page.getByRole('button', { name: '连接', exact: true }).click();
const row = page.getByRole('button', { name: new RegExp(`^流式 ${scenario}`) }).first();
if (!await row.isVisible().catch(() => false)) await page.getByRole('button', { name: /会话|菜单|打开侧栏/ }).first().click().catch(() => undefined);
await row.click({ timeout: 30_000 });
const pane = page.locator('.conversation-pane[data-selected="true"]');
const composer = pane.getByRole('textbox', { name: '消息', exact: true });
await composer.waitFor({ timeout: 30_000 });
await composer.fill('hold 流式');
await pane.getByRole('button', { name: '发送', exact: true }).click();
await pane.locator('[data-streaming]').waitFor({ timeout: 20_000 }).catch(() => undefined);

// The host streams 40 parts, 500 ms apart (20 s); the path fails from part 6 on.
const parts = Array.from({ length: 40 }, (_, i) => `段${i}。`);
const streaming = (async () => {
  for (const [i, text] of parts.entries()) {
    if (i === 12) {
      await host('event', { id, event: { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' } } });
    }
    if (i === 16) {
      await host('event', { id, event: { type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false } });
    }
    await host('emit', { id, text });
    await sleep(500);
  }
})();
// What the thread shows every 500 ms until the end: a moment that holds the reply twice, the prompt other than once, or
// less of the reply than shown before is a glitch, even if the end is right.
const samples = [];
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    const sample = await pane.evaluate(thread => {
      const turns = [...thread.querySelectorAll('article.session-message')];
      const replies = turns.filter(node => node.getAttribute('data-role') === 'assistant').map(node => node.textContent ?? '');
      return { replies: replies.filter(text => text.includes('段0')).length, prompts: turns.filter(node => node.getAttribute('data-role') === 'user'
        && (node.textContent ?? '').includes('hold 流式')).length, parts: Math.max(0, ...replies.map(text => (text.match(/段\d+。/g) ?? []).length)),
        streaming: thread.querySelectorAll('[data-streaming]').length, turns: turns.length };
    }).catch(() => null);
    if (sample) samples.push({ t: Date.now() - t0, ...sample });
    await sleep(500);
  }
})();
await sleep(3_000);
const cdp = await context.newCDPSession(page);
const outage = { 'stream-bh10': 10_000, 'stream-bh20': 20_000, 'stream-bh60': 60_000 }[scenario];
if (outage) {
  marks.push({ t: Date.now() - t0, what: 'blackhole on' });
  net('blackhole', 'on');
  await sleep(outage);
  net('blackhole', 'off');
  marks.push({ t: Date.now() - t0, what: 'blackhole off' });
} else if (scenario === 'stream-fade') {
  net('fade', '1500', '4000', '20');
} else if (scenario === 'stream-newip') {
  net('newip');
} else if (scenario === 'stream-freeze') {
  net('blackhole', 'on');
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(30_000);
  net('blackhole', 'off');
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
}
await streaming;
await host('settle', { id });
const settledAt = Date.now();
// The page has 30 s to show the turn as the host holds it.
const whole = parts.join('');
let converged = null;
for (let waited = 0; waited < 30_000; waited += 500) {
  const done = await pane.evaluate((thread, text) => {
    const replies = [...thread.querySelectorAll('article[data-role="assistant"]')].map(node => node.textContent ?? '');
    return replies.some(reply => reply.includes(text)) && !thread.querySelector('[data-streaming]');
  }, whole).catch(() => false);
  if (done) { converged = Date.now() - settledAt; break; }
  await sleep(500);
}
await sleep(2_000);
sampling = false;
await sampler;
const glitches = [];
let most = 0;
for (const sample of samples) {
  if (sample.replies > 1) glitches.push({ t: sample.t, what: `the reply shown ${sample.replies} times` });
  if (sample.prompts !== 1) glitches.push({ t: sample.t, what: `the prompt shown ${sample.prompts} times` });
  if (sample.parts < most) glitches.push({ t: sample.t, what: `the reply went back from ${most} to ${sample.parts} parts` });
  most = Math.max(most, sample.parts);
}
const dom = await pane.evaluate(thread => ({
  turns: [...thread.querySelectorAll('article.session-message')].map(node => ({
    role: node.getAttribute('data-role'), streaming: node.hasAttribute('data-streaming'),
    text: (node.querySelector('.session-message-body, .markdown') ?? node).textContent?.trim().slice(0, 400) ?? '' })),
  tools: [...thread.querySelectorAll('details.session-tool')].map(node => ({ key: node.getAttribute('data-tool-key'), state: node.getAttribute('data-state') })),
  folds: (thread.innerText.match(/\d+ 次工具调用/g) ?? []),
  status: [...thread.querySelectorAll('*')].map(node => node.childElementCount === 0 ? node.textContent?.trim() : '')
    .find(text => text === '运行中' || text === '空闲' || text === '等待权限或输入' || text === '已暂停') ?? null,
  scroll: (() => {
    const box = thread.querySelector('[role="region"][aria-label="会话历史"]') ?? thread;
    return { top: Math.round(box.scrollTop), height: box.scrollHeight, client: box.clientHeight };
  })(),
}));
await page.screenshot({ path: `${shots}/${scenario}-${new URL(base).protocol === 'https:' ? 'h2' : 'h1'}.png` });
const history = await host(`history?id=${id}`) ?? [];
const replies = dom.turns.filter(turn => turn.role === 'assistant');
const users = dom.turns.filter(turn => turn.role === 'user');
const findings = [];
if (converged === null) findings.push('the reply never showed whole within 30 s of the host settling it');
if (dom.turns.some(turn => turn.streaming)) findings.push('a reply still marked streaming');
if (replies.filter(turn => turn.text.includes('段0。')).length > 1) findings.push('the reply shows more than once (a half beside the whole?)');
if (users.filter(turn => turn.text.includes('hold 流式')).length !== 1) findings.push(`the prompt shows ${users.filter(turn => turn.text.includes('hold 流式')).length} times`);
const order = dom.turns.map(turn => turn.role).filter(role => role === 'user' || role === 'assistant');
const hostOrder = history.map(message => message.role).filter(role => role === 'user' || role === 'assistant');
if (order.join(',') !== hostOrder.join(',')) findings.push(`turn order ${order.join(',')} vs the host's ${hostOrder.join(',')}`);
if (dom.folds.length !== 1 || !dom.folds[0].startsWith('1 次工具调用')) findings.push(`tool calls read ${JSON.stringify(dom.folds)}, not one`);
if (dom.status && dom.status !== '空闲') findings.push(`status reads ${dom.status} after the host settled`);
if (dom.scroll.height - dom.scroll.top - dom.scroll.client > 80) findings.push(`not at the end of the thread (${dom.scroll.height - dom.scroll.top - dom.scroll.client}px above it)`);
if (glitches.length) findings.push(`${glitches.length} moments out of ${samples.length} looked wrong: ${[...new Set(glitches.map(glitch => glitch.what))].join('; ')}`);
const trace = (await page.evaluate(() => window.__pfTrace ?? []).catch(() => [])).map(item => ({ ...item, t: item.t - t0 }));
console.log(JSON.stringify({ scenario, base, convergedMs: converged, findings, glitches, marks, requests, trace, dom, history }));
await browser.close();
