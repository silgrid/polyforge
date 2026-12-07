// Helpers the migx e2e files share (migx.test.mjs, browser/): an export package as the export skill writes one, and
// Pi's settings for the model stand-in (../models.mjs on 127.0.0.1:8080).
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');

/** An export package in `dir`: manifest.json first (marked as a test run's), then `size` random bytes, gzipped; its .sha256 beside it. */
export function makePackage(dir, size, name) {
  const header = (file, length) => {
    const block = Buffer.alloc(512);
    block.write(file, 0); block.write('0000644\0', 100); block.write('0000000\0', 108); block.write('0000000\0', 116);
    block.write(`${length.toString(8).padStart(11, '0')}\0`, 124); block.write('00000000000\0', 136); block.write('        ', 148);
    block.write('0', 156); block.write('ustar\0', 257); block.write('00', 263);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return block;
  };
  const manifest = Buffer.from(JSON.stringify({ format: 'pf-v02-export/1', exportId: 'migx', createdAt: '2026-12-04T01:02:03Z',
    source: { environment: 'v0.2-workstation', workspace: '/workspace/demo' }, totals: { entries: 1, bytes: size }, entries: [{ path: 'files/a', size }], test: 'migx' }));
  const pad = n => Buffer.alloc((512 - n % 512) % 512);
  const bytes = gzipSync(Buffer.concat([header('manifest.json', manifest.length), manifest, pad(manifest.length),
    header('files/a', size), randomBytes(size), pad(size), Buffer.alloc(1024)]), { level: 1 });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, `${name}.sha256`), `${sha(bytes)}  ${name}\n`);
  return { path: join(dir, name), name, size: bytes.length, digest: sha(bytes) };
}

/** ~/.pi/agent/{models,settings}.json of a target host whose Pi talks to the stand-in. */
export const piAgent = {
  models: { providers: { fixture: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'mige-model' }] } } },
  settings: { defaultProvider: 'fixture', defaultModel: 'mige-model', defaultThinkingLevel: 'off', retry: { enabled: false } },
};
