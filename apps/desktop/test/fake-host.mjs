import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';

export function html(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>远端页面</title></head><body>${body}</body></html>`);
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}
function sameOrigin(req, origin) {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true;
  const read = req.method === 'GET' || req.method === 'HEAD';
  return read ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

export async function fakeHost(serve, label, hostKey, { tls = false, hostName = '127.0.0.1', body, port, certificate, key } = {}) {
  const host = { label, key: hostKey, tokens: new Set(), posts: [], pages: [], failures: 0, resetAt: 0, version: 1 };
  const listener = async (req, res) => {
    if (req.headers.host !== host.authority) return json(res, 403, { error: '请求的 Host 地址不属于此主机。' });
    const url = new URL(req.url, host.origin);
    const token = /(?:^|;\s*)pi_web_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const authenticated = !!token && host.tokens.has(token);
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      await host.hold;
      host.pages.push({ url: req.url, authenticated });
      if (body) return body(req, res, { authenticated, host });
      return html(res, `<h1>${label} v${host.version}</h1><p>${authenticated ? '已登录' : '未登录'}</p>`);
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found.' });
    if (!sameOrigin(req, host.origin)) return json(res, 403, { error: '请求来源不被允许。' });
    if (url.pathname === '/api/version') return json(res, 200, { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' });
    if (url.pathname === '/api/whoami') return authenticated ? json(res, 200, { ok: true }) : json(res, 401, { error: '需要登录。' });
    if (url.pathname !== '/api/web-auth') return json(res, 404, { error: 'Not found.' });
    if (req.method === 'GET') return json(res, 200, { enabled: true, authenticated });
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' });
    host.posts.push({ origin: req.headers.origin, site: req.headers['sec-fetch-site'], cookie: !!token });
    const now = Date.now();
    if (now >= host.resetAt) {
      host.failures = 0;
      host.resetAt = now + 60_000;
    }
    if (host.failures >= 8) return json(res, 429, { error: 'Too many login attempts.' }, { 'Retry-After': String(Math.ceil((host.resetAt - now) / 1000)) });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { password } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (password !== host.key) {
      host.failures++;
      return json(res, 401, { error: 'Incorrect workstation password.' });
    }
    if (token) host.tokens.delete(token);
    const next = randomBytes(32).toString('base64url');
    host.tokens.add(next);
    json(res, 200, { ok: true }, { 'Set-Cookie': `pi_web_session=${next}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${tls ? '; Secure' : ''}` });
  };
  const { server, origin } = await serve((req, res) => { void listener(req, res).catch(() => res.destroy()); },
    { tls, port, ...(certificate && { certificate }), ...(key && { key }) });
  host.server = server;
  host.origin = origin;
  host.port = server.address().port;
  host.authority = `${hostName}:${host.port}`;
  return host;
}

export async function openManualForm(launcher) {
  const dialog = launcher.getByRole('dialog', { name: '添加远程主机' });
  if (!await dialog.count()) await launcher.getByRole('button', { name: '添加远程主机', exact: true }).click();
  await dialog.getByRole('tab', { name: '连接已有主机' }).click();
  await expect(dialog).toBeVisible();
  return dialog;
}
export async function addFromLauncher(launcher, name, origin, hostKey) {
  const dialog = await openManualForm(launcher);
  await dialog.getByLabel('主机名称', { exact: true }).fill(name);
  await dialog.getByLabel('主机地址', { exact: true }).fill(origin);
  await dialog.getByLabel('主机密钥', { exact: true }).fill(hostKey);
  await dialog.getByRole('button', { name: '添加并打开' }).click();
  return dialog;
}
export async function quit(app, patience = 5000) {
  const exited = once(app.process(), 'exit');
  await app.evaluate(({ app: mainApp }) => { setTimeout(() => mainApp.quit(), 10); });
  const [code, signal] = await Promise.race([exited, delay(patience, [-1, 'timeout'], { ref: false })]);
  assert.deepEqual([code, signal], [0, null]);
}
