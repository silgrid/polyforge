// A dev server stand-in for the preview tests (preview.test.ts, preview-station.test.ts), run as a process of its own:
// the station never forwards to a port its own process listens on. Routes by the path's last segment under any
// prefix; `node preview-upstream.mjs [host]` prints `listening <port>` once it serves.
//   echo     {count, method, url, headers (raw), length, sha256} of the request as it arrived (count: echoes so far)
//   big      ?mb=N megabytes of 0x07, with a content-length
//   stream   an event stream: `data: first` at once, `data: last` and the end once /release is asked
//   release  ends every open stream; hangup: the connection is dropped before any answer
//   redirect 302 to http://localhost:<port>/preview/<port>/target?x=1; away: 302 to https://example.com/elsewhere
//   headers  201 Made Here with four Set-Cookie (pi_web_session and pi_web_session_8443 among them), Service-Worker-Allowed, Clear-Site-Data, x-kept
//   framed   X-Frame-Options DENY and a CSP with frame-ancestors 'none' (?only: that directive alone), x-kept
//   anything else: a small HTML page naming the request
// Upgrades: …/refuse answers 400; any other is a WebSocket that first sends {host, origin} it saw, then echoes each
// text frame back as `echo:<text>`.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const host = process.argv[2] ?? '127.0.0.1';
let port = 0;
let echoes = 0;
const open = [];

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://upstream');
  const name = url.pathname.split('/').pop();
  if (name === 'echo') {
    const hash = createHash('sha256');
    let length = 0;
    for await (const chunk of req) {
      hash.update(chunk);
      length += chunk.length;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: ++echoes, method: req.method, url: req.url, headers: req.rawHeaders, length, sha256: hash.digest('hex') }));
  }
  if (name === 'big') {
    const mb = Number(url.searchParams.get('mb'));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(mb * 1024 * 1024) });
    const chunk = Buffer.alloc(1024 * 1024, 7);
    for (let i = 0; i < mb; i++) if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve));
    return res.end();
  }
  if (name === 'stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    open.push(() => res.end('data: last\n\n'));
    return;
  }
  if (name === 'hangup') return void req.socket.destroy();
  if (name === 'release') {
    for (const end of open.splice(0)) end();
    return res.end('released');
  }
  if (name === 'redirect') {
    res.writeHead(302, { location: `http://localhost:${port}/preview/${port}/target?x=1` });
    return res.end();
  }
  if (name === 'framed') {
    const policy = url.searchParams.has('only') ? "frame-ancestors 'none'" : "default-src 'self'; frame-ancestors 'none'; img-src *";
    res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': policy, 'x-kept': 'yes' });
    return res.end('<p>framed</p>');
  }
  if (name === 'away') {
    res.writeHead(302, { location: 'https://example.com/elsewhere' });
    return res.end();
  }
  if (name === 'headers') {
    res.writeHead(201, 'Made Here', ['set-cookie', 'a=1; Path=/', 'set-cookie', 'pi_web_session=forged; Path=/', 'set-cookie', 'pi_web_session_8443=forged; Path=/', 'Set-Cookie', 'b=2',
      'service-worker-allowed', '/', 'clear-site-data', '"cookies"', 'x-kept', 'yes']);
    return res.end('ok');
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<p>upstream ${req.method} ${req.url}</p>`);
});

/** One unmasked text frame (server to client). */
function frame(text) {
  const payload = Buffer.from(text);
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([head, payload]);
}

server.on('upgrade', (req, socket) => {
  if (req.url.endsWith('/refuse')) {
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-type: text/plain\r\ncontent-length: 7\r\nconnection: close\r\n\r\nrefused');
    return;
  }
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
  socket.write(frame(JSON.stringify({ host: req.headers.host, origin: req.headers.origin ?? null, cookie: req.headers.cookie ?? null })));
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    // Client frames are masked; payloads here stay under 126 bytes.
    while (pending.length >= 6) {
      const opcode = pending[0] & 15;
      const length = pending[1] & 127;
      if (pending.length < 6 + length) return;
      const mask = pending.subarray(2, 6);
      const payload = Buffer.from(pending.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]));
      pending = pending.subarray(6 + length);
      if (opcode === 8) return void socket.end();
      if (opcode === 1) socket.write(frame(`echo:${payload}`));
    }
  });
  socket.on('error', () => socket.destroy());
});

server.listen(0, host, () => {
  port = server.address().port;
  process.stdout.write(`listening ${port}\n`);
});
