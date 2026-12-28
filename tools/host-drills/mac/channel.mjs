// The dev channel as the client reads it: a signed manifest naming the version in /run/rig/offer (404 when empty), and the
// package itself; the same for the app's version in /run/rig/app-offer (a wrong digest while /run/rig/app-bad is there). Sent at /run/rig/rate bytes a second when that file is not empty.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { createReadStream, appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
const key = createPrivateKey(readFileSync('/work/channel.key')), text = f => { try { return readFileSync(`/run/rig/${f}`, 'utf8').trim(); } catch { return ''; } };
const shas = new Map();
function sha(file) {
  if (!shas.has(file)) shas.set(file, createHash('sha256').update(readFileSync(`/work/pkg/${file}`)).digest('hex'));
  return shas.get(file);
}
// 8443 for the app (its resolver rule), 443 for the station (/etc/hosts).
for (const port of [8443, 443]) createServer({ key: readFileSync('/work/tls.key'), cert: readFileSync('/work/tls.crt') }, async (req, res) => {
  const offer = text('offer'), base = '/channels/dev/bundle/darwin-arm64';
  appendFileSync('/run/rig/channel.log', `${new Date().toISOString()} ${req.url}\n`);
  if (offer && req.url === `${base}/manifest.json`) {
    const { minClient } = JSON.parse(execFileSync('tar', ['-xOf', `/work/pkg/${offer}.tar`, '.release.json'], { encoding: 'utf8' }));
    const payload = Buffer.from(JSON.stringify({ schema: 1, kind: 'native-host', channel: 'dev', version: offer, published: '2026-12-26T00:00:00Z', minClient, sha256: sha(`${offer}.tar`) }));
    // The key id is the shipped one: the app's own check of it stays; only the public key behind it is the rig's.
    return res.end(JSON.stringify({ key: 'dev-1a312310322d2bf5', payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') }));
  }
  if (text('app-offer') && req.url === '/channels/dev/mac/manifest.json') {
    const version = text('app-offer'), packed = `app-${version}.dmg`;
    const payload = Buffer.from(JSON.stringify({ schema: 1, kind: 'mac-app', channel: 'dev', version, published: '2026-12-26T00:00:00Z', arch: 'arm64',
      ...existsSync(`/work/pkg/${packed}`) && { file: `Polyforge-${version}-arm64.dmg`, sha256: existsSync('/run/rig/app-bad') ? '0'.repeat(64) : sha(packed) } }));
    return res.end(JSON.stringify({ key: 'dev-1a312310322d2bf5', payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') }));
  }
  const version = new RegExp(`^${base}/([^/]+)/polyforge-host-\\1-darwin-arm64\\.tar$`).exec(req.url)?.[1], app = /^\/channels\/dev\/mac\/Polyforge-([^/]+)-arm64\.dmg$/.exec(req.url)?.[1];
  if (!version && !app) return res.writeHead(404).end();
  const file = version ? `/work/pkg/${version}.tar` : `/work/pkg/app-${app}.dmg`, rate = Number(text('rate'));
  const gone = new Promise(done => res.once('close', done));
  res.writeHead(200, { 'content-length': statSync(file).size });
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) {
      if (res.destroyed) return;
      if (!res.write(chunk)) await Promise.race([once(res, 'drain'), gone]);
      if (rate) await sleep(chunk.length / rate * 1000);
    }
    res.end();
  } catch { res.destroy(); }
}).listen(port, '127.0.0.1');
