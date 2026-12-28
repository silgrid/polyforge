// Usage: node test-server.mjs --dir DIR --cert PEM --key PEM --log FILE; prints the port. /<options>/<file>, options "-" or a list.
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { dir: { type: 'string' }, cert: { type: 'string' }, key: { type: 'string' },
  log: { type: 'string' }, port: { type: 'string', default: '0' } } });
const counters = new Map();
let connections = 0;
let active = 0;
let peak = 0;
const offered = [];

function once(key, limit) {
  const used = counters.get(key) ?? 0;
  if (used >= limit) return false;
  counters.set(key, used + 1);
  return true;
}

const server = https.createServer({ cert: readFileSync(values.cert), key: readFileSync(values.key),
  ALPNCallback: ({ protocols }) => { offered.push(protocols.join(' ')); return protocols.includes('http/1.1') ? 'http/1.1' : undefined; } }, (req, res) => {
  const record = { path: req.url, range: req.headers.range ?? null, http: req.httpVersion, conn: req.socket.pfId, status: 0, bytes: 0,
    alpn: req.socket.alpnProtocol || null, start: Math.round(performance.now()) };
  const done = () => { appendFileSync(values.log, `${JSON.stringify({ ...record, peak, end: Math.round(performance.now()) })}\n`); };
  res.on('close', done);
  const match = /^\/([^/]+)\/((?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+)$/.exec(req.url);
  if (req.url === '/stats') {
    res.end(JSON.stringify({ connections, peak, offered }));
    return;
  }
  if (!match || match[2].split('/').some(part => /^\.+$/.test(part))) { record.status = 404; res.writeHead(404).end(); return; }
  const [, optionText, name] = match;
  const opt = {};
  for (const item of optionText === '-' ? [] : optionText.split(',')) {
    const [k, v] = item.split('=');
    opt[k] = v ?? true;
  }
  if (opt.status) {
    const [code, count] = opt.status.split(':').map(Number);
    if (once(`status:${optionText}`, count)) { record.status = code; res.writeHead(code).end(); return; }
  }
  if (opt.redirect) { record.status = 302; res.writeHead(302, { location: `/-/${name}` }).end('moved'); return; }
  let size;
  try { size = statSync(join(values.dir, name)).size; } catch { record.status = 404; res.writeHead(404).end('no'); return; }
  const data = readFileSync(join(values.dir, name));
  let start = 0;
  let end = size - 1;
  let status = 200;
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  const probe = req.headers.range === 'bytes=0-0';
  if (range && !opt.norange && !(opt.rangelost && !probe)) {
    start = Number(range[1]);
    end = Math.min(Number(range[2]), size - 1);
    if (start > end) { record.status = 416; res.writeHead(416, { 'content-range': `bytes */${size}` }).end(); return; }
    status = 206;
  }
  if (opt.refuse && status === 206 && !probe && start === Number(opt.refuse)) { record.status = 404; res.writeHead(404).end(); return; }
  const headers = { 'content-length': end - start + 1, 'accept-ranges': opt.norange ? 'none' : 'bytes', 'content-type': 'application/octet-stream' };
  if (status === 206) {
    const shift = opt.badrange && !probe ? 1 : 0;
    headers['content-range'] = `bytes ${start + shift}-${end + shift}/${size}`;
  }
  record.status = status;
  res.writeHead(status, headers);
  let body = Buffer.from(data.subarray(start, end + 1));
  if (opt.corrupt !== undefined) {
    const at = Number(opt.corrupt) - start;
    if (at >= 0 && at < body.length) body[at] ^= 0xff;
  }
  let limit = body.length;
  let hang = false;
  if (opt.cut) {
    const [k, n] = opt.cut.split(':').map(Number);
    if (once(`cut:${optionText}`, n)) limit = Math.min(limit, k);
  }
  if (opt.stall) {
    const [k, n] = opt.stall.split(':').map(Number);
    if (once(`stall:${optionText}`, n)) { limit = Math.min(limit, k); hang = true; }
  }
  const rate = opt.rate ? Number(opt.rate) : 0;
  const chunk = rate ? Math.max(1024, Math.floor(rate / 20)) : 1 << 20;
  let sent = 0;
  const pump = () => {
    if (res.destroyed) return;
    if (sent >= limit) {
      if (limit === body.length) res.end();
      else if (!hang) res.destroy();
      return;
    }
    const piece = body.subarray(sent, Math.min(limit, sent + chunk));
    sent += piece.length;
    record.bytes = sent;
    const ok = res.write(piece);
    const next = () => (rate ? setTimeout(pump, (piece.length / rate) * 1000) : setImmediate(pump));
    if (ok) next(); else res.once('drain', next);
  };
  pump();
});
server.on('secureConnection', socket => {
  socket.pfId = ++connections;
  active++;
  peak = Math.max(peak, active);
  socket.on('close', () => { active--; });
});
server.listen(Number(values.port), '127.0.0.1', () => { process.stdout.write(`${server.address().port}\n`); });
