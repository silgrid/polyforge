// tty.test.ts — stdin as Go's CLI reads it: io.ReadAll of fd 0 across
// several writes, readOneLine's "\r\n" trim, termiosOK false on a pipe.
// (readSecretLine needs a real terminal; it is not exercised here.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tty = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'kernel', 'tty.ts');

function child(code: string, feed: (w: NodeJS.WritableStream) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', `import * as t from ${JSON.stringify('file://' + tty)};\n${code}`], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('error', reject);
    p.on('exit', (c) => (c === 0 ? resolve(out) : reject(new Error(`exit ${c}`))));
    feed(p.stdin);
  });
}

test('tty: readAllFd reads fd 0 to its end across several writes; termiosOK is false on a pipe', { timeout: 20_000 }, async () => {
  const out = await child('process.stdout.write(`${t.readAllFd(0).length} ${t.termiosOK(0)}`)', (w) => {
    w.write(Buffer.alloc(100_000, 0x61));
    setTimeout(() => w.end(Buffer.alloc(150_000, 0x62)), 100);
  });
  assert.equal(out, '250000 false');
});

test('tty: readOneLine stops at the first newline and trims "\\r\\n"', { timeout: 20_000 }, async () => {
  const out = await child('process.stdout.write(JSON.stringify([t.readOneLine(0), t.readOneLine(0), t.readOneLine(0)]))', (w) => w.end('key-1\r\nsecond\nlast'));
  assert.equal(out, '["key-1","second","last"]');
});
