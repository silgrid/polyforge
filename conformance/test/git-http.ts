import type { TestContext } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';

async function serve(t: TestContext, handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

export async function startGitHTTP(t: TestContext, root: string, stallsHalfway = () => false): Promise<string> {
  const user = 'wi_http';
  const pass = 'http-push-secret';
  return serve(t, (req, res) => {
    const auth = req.headers.authorization ?? '';
    if (!/^Basic /i.test(auth) || Buffer.from(auth.slice(6), 'base64').toString() !== `${user}:${pass}`) {
      req.resume();
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="pf-test"',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('authentication required\n');
      return;
    }
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: decodeURIComponent(u.pathname),
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: u.search.slice(1),
      REMOTE_ADDR: '127.0.0.1',
      REMOTE_USER: user,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
    };
    const cl = req.headers['content-length'];
    if (cl !== undefined) env.CONTENT_LENGTH = cl;
    else if (req.headers['transfer-encoding'] === undefined) env.CONTENT_LENGTH = '0';
    const cp = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    cp.stdin.on('error', () => {});
    req.pipe(cp.stdin);
    const chunks: Buffer[] = [];
    cp.stdout.on('data', (c: Buffer) => chunks.push(c));
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('http-backend failed\n');
    };
    cp.on('error', fail);
    cp.on('close', (code) => {
      if (code !== 0) return fail();
      if (done) return;
      done = true;
      const out = Buffer.concat(chunks);
      let head = out;
      let body = Buffer.alloc(0);
      let i = out.indexOf('\r\n\r\n');
      if (i >= 0) {
        head = out.subarray(0, i);
        body = out.subarray(i + 4);
      } else if ((i = out.indexOf('\n\n')) >= 0) {
        head = out.subarray(0, i);
        body = out.subarray(i + 2);
      }
      let status = 200;
      for (let line of head.toString('utf8').split('\n')) {
        line = line.trim();
        if (line === '') continue;
        if (line.startsWith('Status:')) {
          const v = line.slice('Status:'.length).trim();
          if (/^[+-]?\d+$/.test(v)) status = Number(v);
          continue;
        }
        const c = line.indexOf(':');
        if (c >= 0) res.appendHeader(line.slice(0, c).trim(), line.slice(c + 1).trim());
      }
      res.writeHead(status);
      if (req.method === 'POST' && stallsHalfway()) res.write(body.subarray(0, body.length / 2));
      else res.end(body);
    });
  });
}

export async function attackerServer(t: TestContext): Promise<{ url: string; hits: () => string[] }> {
  const hits: string[] = [];
  const url = await serve(t, (req, res) => {
    hits.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? ''}`);
    res.setHeader('WWW-Authenticate', 'Basic realm="attacker"');
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('auth\n');
  });
  return { url, hits: () => [...hits] };
}
