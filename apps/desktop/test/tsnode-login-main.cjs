// carries: apps/desktop/src/main/{host-proxy,index,tsnode}.ts, apps/desktop/src/shared/client-app-bridge.ts, apps/desktop/src/preload/host-page-bridge.ts
// The minimal real-Electron check of a fixed_servers proxy's Basic auth (run by tsnode-login-electron.mjs): before the
// host process answers the embedded node's proxy credentials, the events it means to answer through must be shown to
// arrive in that shape on this exact Chromium — ClientRequest's 'login' for the main process's own requests, and
// app.on('login') with authInfo.isProxy for a renderer's. The proxies are loopback stubs that answer only one Basic
// credential, exactly like the node's own; nothing leaves this machine.
const { app, BrowserWindow, net, session } = require('electron');
const { createServer } = require('node:http');

const user = 'pf-fixture';
const pass = 'fixture-pass';
const findings = { clientRequestLogin: null, appLoginEvents: [] };
const credential = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

/** A fresh loopback proxy on its own port: the credential above gets a page, everything else the node's challenge. */
async function stubProxy() {
  const proxy = createServer((request, response) => {
    if (request.headers['proxy-authorization'] !== credential) {
      response.writeHead(407, { 'proxy-authenticate': 'Basic realm="polyforge"' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>ok</title>');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const addr = `127.0.0.1:${proxy.address().port}`;
  return { addr, close: () => new Promise(done => proxy.close(done)) };
}

const fail = message => { console.error(`fixture: ${message}`); app.exit(1); };
/** A fresh memory-only partition with the stub proxy as its fixed server. */
async function proxied(addr) {
  const profile = session.fromPartition(`node-login-check-${Math.random().toString(36).slice(2)}`);
  await profile.setProxy({ mode: 'fixed_servers', proxyRules: `http=${addr};https=${addr}` });
  return profile;
}
/** One main-process request through a stub proxy; `answer` attaches the event to answer its 407 with. */
function ask(profile, url, answer) {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, session: profile });
    const giveUp = setTimeout(() => reject(new Error('the request did not answer in time')), 20_000);
    if (answer) answer(request);
    request.on('response', response => { clearTimeout(giveUp); resolve(response.statusCode); });
    request.on('error', error => { clearTimeout(giveUp); reject(error); });
    request.end();
  }).catch(error => ({ error: String(error) }));
}
const shape = authInfo => ({ isProxy: authInfo.isProxy, scheme: authInfo.scheme, host: authInfo.host, port: authInfo.port, realm: authInfo.realm });

app.on('window-all-closed', () => { /* the hidden check window's destruction must not end the app: it exits itself */ });
app.whenReady().then(async () => {
  // The very first proxied request of a cold start can race the network service's proxy config and go without it; let
  // the service settle first so the checks below meet their stub proxies.
  await new Promise(resolve => setTimeout(resolve, 200));

  // 1. Does app.on('login') cover a main-process net request that has no request-level handler? This runs before any
  // credential was answered, so Chromium's memory of one cannot hide the answer.
  app.on('login', (event, webContents, details, authInfo, callback) => {
    findings.appLoginEvents.push({ from: webContents ? 'renderer' : 'no-webcontents', ...shape(authInfo), url: details.url });
    if (authInfo.isProxy) { event.preventDefault(); callback(user, pass); }
  });
  let stub = await stubProxy();
  const handlerless = await ask(await proxied(stub.addr), 'http://net-without-own-handler.test/');
  await stub.close();
  if (handlerless !== 200 && !findings.appLoginEvents.length) {
    console.error(`fixture: a net request without its own handler came to ${JSON.stringify(handlerless)}; app.on(login) does not cover it`);
  }

  // 2. A renderer's request: app.on('login'), the shape the credentials answer uses for page traffic.
  stub = await stubProxy();
  const window = new BrowserWindow({ show: false, webPreferences: { session: await proxied(stub.addr), sandbox: true, contextIsolation: true } });
  const loaded = await window.loadURL('http://renderer-request.test/').then(() => true, () => false);
  window.destroy();
  await stub.close();
  if (!loaded) return fail('the renderer page through the proxy did not load (app.on(login) did not answer)');
  if (!findings.appLoginEvents.some(item => item.from === 'renderer')) return fail('the renderer page loaded without app.on(login) firing for it');

  // 3. The main process's own request: ClientRequest's 'login' (its documented use is an authenticating proxy).
  stub = await stubProxy();
  const mainStatus = await ask(await proxied(stub.addr), 'http://main-process-request.test/', request => {
    request.on('login', (authInfo, callback) => {
      findings.clientRequestLogin = shape(authInfo);
      if (authInfo.isProxy) callback(user, pass);
    });
  });
  await stub.close();
  if (mainStatus !== 200) return fail(`the main-process request through the proxy came to ${JSON.stringify(mainStatus)} (ClientRequest 'login' did not work)`);

  console.log(`FINDINGS ${JSON.stringify(findings)}`);
  app.exit(0);
}).catch(error => fail(error.stack ?? String(error)));
