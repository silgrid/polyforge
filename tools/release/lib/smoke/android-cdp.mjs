// android-cdp.mjs: evaluates one expression in the Android shell's WebView page over the DevTools protocol (debuggable
// builds only: the Redroid smoke build) and prints its JSON value. The caller forwards the WebView's devtools socket to
// a local port first (adb forward tcp:<port> localabstract:webview_devtools_remote_<pid>). Same protocol use as
// V/android/e2e/cdp.mjs (AND2); kept here so the release kit does not depend on the Android lane's test files.
//   node android-cdp.mjs <port> '<expression>'
const [port, expression] = process.argv.slice(2);
const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = pages.find(p => p.type === 'page' && /^https?:/.test(p.url));
if (!page) { console.error('no page'); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
const reply = await new Promise(resolve => { ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m); }; });
ws.close();
if (reply.result?.exceptionDetails) { console.error(JSON.stringify(reply.result.exceptionDetails)); process.exit(1); }
console.log(JSON.stringify(reply.result?.result?.value ?? null));
