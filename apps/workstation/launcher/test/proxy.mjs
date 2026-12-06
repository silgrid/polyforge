// A minimal forward proxy for the proxy-variable tests (b5), run inside the tests' private network namespace: CONNECT
// tunnels (https: origins) and absolute-form requests (http: origins). `hosts` maps names only the proxy resolves
// (such as channel.invalid) to addresses, so a client that ignores the proxy variables cannot reach those origins.
// Every request is logged as {method, target, auth}; `deny` answers every CONNECT and every absolute-form request with
// 407 (Proxy Authentication Required). Without a test context `t`
// (driver.mjs) the caller closes it.
import { connect } from 'node:net';
import { createServer, request } from 'node:http';

/** Names a client reads the proxy from (Node's proxyEnv); test runners drop them from the environment they inherit. */
export const proxyVariables = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY'];

export async function startProxy(t, { hosts = {}, deny = false } = {}) {
  const log = [];
  const address = host => hosts[host] ?? host;
  const sockets = new Set();
  const server = createServer((req, res) => {
    log.push({ method: req.method, target: req.url, auth: req.headers['proxy-authorization'] });
    if (deny) return res.writeHead(407, { 'proxy-authenticate': 'Basic realm="test"' }).end();
    let url;
    try { url = new URL(req.url); } catch { return res.writeHead(400).end(); }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = request({ host: address(url.hostname), port: url.port || 80, path: `${url.pathname}${url.search}`,
      method: req.method, headers, agent: false }, answer => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
      answer.once('error', () => res.destroy());
    });
    upstream.once('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, socket, head) => {
    log.push({ method: 'CONNECT', target: req.url, auth: req.headers['proxy-authorization'] });
    if (deny) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    const at = req.url.lastIndexOf(':');
    const upstream = connect(Number(req.url.slice(at + 1)), address(req.url.slice(0, at)), () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.once('error', () => socket.destroy());
    upstream.once('close', () => socket.destroy());
    socket.once('error', () => upstream.destroy());
    socket.once('close', () => upstream.destroy());
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const close = () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); });
  t?.after(close);
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, log, close,
    withAuth: (user, password) => `http://${user}:${password}@127.0.0.1:${port}` };
}
