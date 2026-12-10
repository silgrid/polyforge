// ci-verify.test.mjs: pf CI's gate-verify job (tools/gate/ci-verify.mjs) against a stand-in for the GitHub API: red
// for no result, a changed one and another commit's; green for a valid one, also when it is posted while the job waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commentOf } from '../result.mjs';
import { C1, C2, gateDir, keys, signed, tempDir } from './helpers.mjs';

const k = keys();

/** A fake API: GET /repos/o/r/commits/<sha>/comments answers comments[sha]; every request's authorization is kept. */
async function fakeApi(t) {
  const api = { comments: {}, auth: [] };
  const server = createServer((req, res) => {
    api.auth.push(req.headers.authorization ?? '');
    const m = req.url.match(/^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/comments\?/);
    if (!m) { res.writeHead(404).end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(api.comments[m[1]] ?? []));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  api.url = `http://127.0.0.1:${server.address().port}`;
  return api;
}

function run(t, api, { wait = 0, poll = 1, commit = C1 } = {}) {
  const d = tempDir(t);
  writeFileSync(join(d, 'pub.pem'), k.publicPem);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(gateDir, 'ci-verify.mjs'), '--repo', 'o/r', '--commit', commit, '--api', api.url,
      '--public-key', join(d, 'pub.pem'), '--wait', String(wait), '--poll', String(poll)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    child.on('close', (status) => resolve({ status, out }));
    child.stdin.end('test-token\n');
  });
}
const comment = (text, n = 1) => ({ id: n, html_url: `https://example.invalid/c/${n}`, body: commentOf(text, 'x') });

test('no result: red after the wait, naming the gate host\'s post', async (t) => {
  const api = await fakeApi(t);
  api.comments[C1] = [{ id: 1, html_url: 'u', body: 'looks good to me' }];
  const r = await run(t, api);
  assert.equal(r.status, 1);
  assert.match(r.out, /no valid signed gate result/);
  assert.ok(api.auth.every((a) => a === 'Bearer test-token'), 'the token from stdin goes in the header');
});

test('a changed result (a failed item edited to 0): red, the comment named as skipped', async (t) => {
  const api = await fakeApi(t);
  api.comments[C1] = [comment(signed(C1, k.privatePem, { rcs: { G8: '1' } }).replace('item G8.x 1 run', 'item G8.x 0 run'))];
  const r = await run(t, api);
  assert.equal(r.status, 1);
  assert.match(r.out, /skipped https:\/\/example\.invalid\/c\/1: the signature does not verify/);
});

test('another commit\'s valid result: red', async (t) => {
  const api = await fakeApi(t);
  api.comments[C1] = [comment(signed(C2, k.privatePem))];
  const r = await run(t, api);
  assert.equal(r.status, 1);
  assert.match(r.out, /is of commit 2{40}, not 1{40}/);
});

test('a valid result with a failed item: red, naming it', async (t) => {
  const api = await fakeApi(t);
  api.comments[C1] = [comment(signed(C1, k.privatePem, { rcs: { G2: '1' } }))];
  const r = await run(t, api);
  assert.equal(r.status, 1);
  assert.match(r.out, /failed: G2\.x=1/);
});

test('a valid result: green; the newest valid one counts', async (t) => {
  const api = await fakeApi(t);
  api.comments[C1] = [comment(signed(C1, k.privatePem, { rcs: { Q: '1' } }), 1), comment(signed(C1, k.privatePem), 2), comment('forged', 3)];
  const r = await run(t, api);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /pass: https:\/\/example\.invalid\/c\/2/);
});

test('a result posted while the job waits: green', async (t) => {
  const api = await fakeApi(t);
  setTimeout(() => { api.comments[C1] = [comment(signed(C1, k.privatePem))]; }, 1500);
  const r = await run(t, api, { wait: 20, poll: 1 });
  assert.equal(r.status, 0, r.out);
});

test('usage: a short sha is refused', async (t) => {
  const api = await fakeApi(t);
  const r = await run(t, api, { commit: 'abc' });
  assert.equal(r.status, 2);
});
