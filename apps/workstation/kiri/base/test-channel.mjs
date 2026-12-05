// A local test channel for test-in-image.sh's seedless first-boot gate (boot/CONTRACT.md 附录 B2): one Bundle built
// from stage 0's fake stage 1 (boot/test/fixtures, signed with the TEST-ONLY key of boot/test/vectors — never trusted
// by a real image; the gate mounts this channel.json over the image's for that one container).
//   node test-channel.mjs make OUT ORIGIN VERSION   OUT/channel.json + OUT/srv/channels/test/{bundle/<arch>/manifest.json, blobs/sha256/*}
//   node test-channel.mjs serve OUT PORT            serves OUT/srv on 127.0.0.1:PORT (GET only, no redirects)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, normalize } from 'node:path';
import { ARCH, KEY_ID, bundle } from '../../boot/test/harness.mjs';
import { TEST_PUBLIC_KEY_PEM } from '../../boot/test/vectors/make-vectors.mjs';

const [command, out, arg, version] = process.argv.slice(2);
if (command === 'make' && out && arg && version) {
  const root = join(out, 'srv/channels/test');
  const release = bundle(version);
  mkdirSync(join(root, 'bundle', ARCH), { recursive: true });
  mkdirSync(join(root, 'blobs/sha256'), { recursive: true });
  writeFileSync(join(root, 'bundle', ARCH, 'manifest.json'), release.raw);
  for (const [sha, bytes] of release.blobs) writeFileSync(join(root, 'blobs/sha256', sha), bytes);
  writeFileSync(join(out, 'channel.json'), JSON.stringify({ channel: 'test', origins: [arg], root: '/channels/test', keyId: KEY_ID,
    publicKeyPem: TEST_PUBLIC_KEY_PEM }));
  process.stdout.write(`${JSON.stringify({ version, arch: ARCH, keyId: KEY_ID })}\n`);
} else if (command === 'serve' && out && /^\d+$/.test(arg ?? '')) {
  createServer((req, res) => {
    const path = normalize(new URL(req.url, 'http://x').pathname);
    let body;
    try { if (req.method !== 'GET' || path.includes('..')) throw 0; body = readFileSync(join(out, 'srv', path)); } catch { return res.writeHead(404).end(); }
    process.stdout.write(`GET ${path}\n`);
    res.writeHead(200, { 'content-length': body.length }).end(body);
  }).listen(Number(arg), '127.0.0.1');
} else {
  process.stderr.write('usage: test-channel.mjs make OUT ORIGIN VERSION | serve OUT PORT\n');
  process.exitCode = 2;
}
