// feedback.test.ts — the report's shape and checks, the install key, the outbox's moves and the signed calls, against
// an in-memory fetch (no network): a report the intake does not take stays queued with a growing wait, survives a new
// process, and is sent once the intake answers; a final refusal moves it aside; the install id and signature are the
// Go intake's (vector computed with internal/common/machinesign and FeedbackInstallID's formula).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fb from '../src/feedback/index.ts';
import { canonical, privateKeyFromSeed, publicKeyRaw, sign } from '../src/machinesign/index.ts';

const T = { timeout: 20_000 };

function tmp(): { root: string; done(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'pfcore-fb-'));
  return { root: join(dir, 'feedback'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/** A fake intake: checks each request's install signature like the Go intake, then answers what `answer` says. */
function fakeIntake(answer: (method: string, body: string) => { status: number; body: string } | Error) {
  const seen: { method: string; url: string; body: string; installID: string }[] = [];
  const fetchFn: fb.Fetch = async (url, init) => {
    const h = init.headers;
    const pub = Buffer.from(h['X-PF-Install-Key']!, 'base64');
    const id = fb.installID(pub);
    const body = init.body ? Buffer.from(init.body) : Buffer.alloc(0);
    const msg = canonical(init.method, new URL(url).pathname, body, BigInt(h['X-PF-Timestamp']!), id, h['X-PF-Nonce']!);
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
    assert.ok(verify(null, msg, key, Buffer.from(h['X-PF-Signature']!, 'hex')), 'the install signature verifies');
    seen.push({ method: init.method, url, body: body.toString('utf8'), installID: id });
    const a = answer(init.method, body.toString('utf8'));
    if (a instanceof Error) throw a;
    return { status: a.status, text: async () => a.body };
  };
  return { fetchFn, seen };
}

const draft = (): fb.Draft => ({
  kind: 'bug',
  summary: '  the step hung  ',
  expected: 'it finishes',
  error_code: 'DAEMON-410',
  versions: { pf: 'v0.3.0-rc.3', empty: '' },
  items: [fb.item('system', 'System', 'os: linux'), { id: 'chat', label: 'Chat', content: 'secret talk', keep: false }],
});

test('the install id and signature are the Go intake\'s', T, () => {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const key = privateKeyFromSeed(seed);
  const raw = publicKeyRaw(key);
  assert.equal(raw.toString('base64'), 'ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=');
  const id = fb.installID(raw);
  assert.equal(id, 'fbi_65b60673d6ed884bf01c2c222d82ada0');
  assert.equal(
    sign(key, 'POST', '/api/v1/feedback', Buffer.from('{"id":"r1","summary":"s"}'), 1765000000, id, '0123456789abcdef0123456789abcdef'),
    '00fb7c8adabc8d727e143a754332978ee79071d693bb04975c77880123679573dfe6367d27d2c21dde4be698737a66fd5a8e9c62b3b7d46708cc0e91744b9f04',
  );
});

test('a reviewed draft: removed and keep:false items stay out, empty versions drop, bounds and kinds are checked', T, () => {
  const r = fb.reportOf(draft(), 'r1');
  assert.deepEqual(r, {
    id: 'r1', kind: 'bug', summary: 'the step hung', expected: 'it finishes', error_code: 'DAEMON-410',
    versions: { pf: 'v0.3.0-rc.3' }, context: [{ id: 'system', label: 'System', content: 'os: linux' }],
  });
  assert.throws(() => fb.reportOf({ ...draft(), summary: ' ' }, 'r1'), /no summary/);
  assert.throws(() => fb.reportOf({ ...draft(), kind: 'rant' }, 'r1'), /bug or suggestion/);
  assert.throws(() => fb.reportOf({ ...draft(), items: [{ id: 'big', label: 'x', content: 'a'.repeat(fb.MAX_TEXT_BYTES) }] }, 'r1'), /over the 262144-byte bound/);
});

test('an item keeps the last 200 lines and at most 32 KB, whole characters', T, () => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const t = fb.tail(lines);
  assert.equal(t.split('\n').length, 200);
  assert.ok(t.startsWith('line 300\n') && t.endsWith('line 499'));
  const wide = fb.tail('é'.repeat(40_000));
  assert.ok(Buffer.byteLength(wide) <= fb.ITEM_MAX_BYTES);
  assert.ok(!wide.includes('�'));
  assert.equal(fb.item('x', 'X', 'abc').bytes, 3);
});

test('the secret scan names the field holding a credential shape; a clean report passes', T, () => {
  assert.equal(fb.scanReport(fb.reportOf(draft(), 'r1')), null);
  const d = draft();
  d.items!.push(fb.item('log', 'Log tail', 'token: ghp_' + 'a'.repeat(36)));
  assert.deepEqual(fb.scanReport(fb.reportOf(d, 'r1')), { where: 'context.log', pattern: 'github_token' });
});

test('a screenshot is a PNG or JPEG of at most 1 MB', T, () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(10)]);
  assert.equal(fb.screenshotOf(png).type, 'image/png');
  assert.equal(fb.screenshotOf(Buffer.from([0xff, 0xd8, 0xff, 0])).type, 'image/jpeg');
  assert.throws(() => fb.screenshotOf(Buffer.from('GIF89a')), /neither a PNG nor a JPEG/);
  assert.throws(() => fb.screenshotOf(Buffer.concat([png, Buffer.alloc(fb.MAX_SCREENSHOT_BYTES)])), /over the/);
});

test('the install key is made once, 0600, and read back the same', T, () => {
  const t = tmp();
  try {
    const a = fb.installKey(t.root);
    const b = fb.installKey(t.root);
    assert.equal(a.id, b.id);
    assert.match(a.id, /^fbi_[0-9a-f]{32}$/);
    assert.equal(statSync(join(t.root, fb.InstallKeyFile)).mode & 0o777, 0o600);
    assert.equal(statSync(t.root).mode & 0o777, 0o700);
  } finally {
    t.done();
  }
});

test('offline: the report stays queued with a growing wait, a new process finds it, and it is sent once the intake answers', T, async () => {
  const t = tmp();
  try {
    let clock = Date.parse('2026-12-08T10:00:00Z');
    const now = () => new Date(clock);
    const r = fb.reportOf(draft(), 'r-off');
    fb.enqueue(t.root, 'https://hub.example.invalid', r, now());
    assert.equal(statSync(join(t.root, fb.OutboxDir, 'r-off.json')).mode & 0o777, 0o600);
    let mode: 'down' | 'closed' | 'up' = 'down';
    const intake = fakeIntake(() => {
      if (mode === 'down') return new Error('connect ECONNREFUSED');
      if (mode === 'closed') return { status: 404, body: '404 page not found\n' };
      return { status: 201, body: JSON.stringify({ feedback_id: 'fb_1', work_item_slug: 'polyforge#9', merged: false }) };
    });
    let res = await fb.flush(t.root, { fetch: intake.fetchFn, now });
    assert.equal(res[0]!.outcome.kind, 'kept');
    let e = fb.readBox(t.root, fb.OutboxDir)[0]!;
    assert.equal(e.attempts, 1);
    assert.equal(e.next_at, new Date(clock + 5 * 60_000).toISOString());
    assert.match(e.last_error!, /not reached: connect ECONNREFUSED/);
    // not due yet: nothing is tried
    assert.deepEqual(await fb.flush(t.root, { fetch: intake.fetchFn, now }), []);
    assert.equal(intake.seen.length, 1);
    clock += 5 * 60_000;
    mode = 'closed';
    res = await fb.flush(t.root, { fetch: intake.fetchFn, now });
    assert.equal(res[0]!.outcome.kind, 'kept');
    e = fb.readBox(t.root, fb.OutboxDir)[0]!;
    assert.equal(e.next_at, new Date(clock + 10 * 60_000).toISOString());
    assert.equal(e.last_error, 'HTTP 404: 404 page not found');
    assert.ok(fb.outboxHasMail(t.root));
    clock += 10 * 60_000;
    mode = 'up';
    res = await fb.flush(t.root, { fetch: intake.fetchFn, now });
    assert.equal(res[0]!.outcome.kind, 'sent');
    assert.ok(!fb.outboxHasMail(t.root));
    const sent = fb.readBox(t.root, fb.SentDir);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.accepted!.work_item_slug, 'polyforge#9');
    assert.equal(sent[0]!.attempts, 3);
    // every try carried the same report id: the intake answers a resend with its first acceptance
    assert.deepEqual(intake.seen.map((s) => (JSON.parse(s.body) as { id: string }).id), ['r-off', 'r-off', 'r-off']);
    assert.equal(new URL(intake.seen[0]!.url).pathname, '/api/v1/feedback');
  } finally {
    t.done();
  }
});

test('a final refusal moves the report to rejected/; 401, 429 and 5xx stay queued', T, async () => {
  const t = tmp();
  try {
    const now = () => new Date('2026-12-08T10:00:00Z');
    for (const [id, status] of [['a', 422], ['b', 429], ['c', 503], ['d', 401], ['e', 400], ['f', 413]] as const) {
      fb.enqueue(t.root, 'https://hub.example.invalid/prefix/', fb.reportOf(draft(), id), now());
      const intake = fakeIntake(() => ({ status, body: JSON.stringify({ code: `CORE-${status}`, detail: 'no' }) }));
      const [r] = await fb.flush(t.root, { fetch: intake.fetchFn, now, only: id });
      assert.equal(r!.outcome.kind, [422, 400, 413].includes(status) ? 'rejected' : 'kept', `HTTP ${status}`);
      assert.equal(new URL(intake.seen[0]!.url).pathname, '/prefix/api/v1/feedback');
    }
    assert.deepEqual(readdirSync(join(t.root, fb.RejectedDir)).sort(), ['a.json', 'e.json', 'f.json']);
    assert.deepEqual(readdirSync(join(t.root, fb.OutboxDir)).sort(), ['b.json', 'c.json', 'd.json']);
    assert.equal(fb.readBox(t.root, fb.RejectedDir).find((e) => e.id === 'a')!.last_error, 'CORE-422: no');
  } finally {
    t.done();
  }
});

test('a report with no endpoint waits in the outbox; the status query is signed and answers the install\'s reports', T, async () => {
  const t = tmp();
  try {
    const now = () => new Date('2026-12-08T10:00:00Z');
    fb.enqueue(t.root, '', fb.reportOf(draft(), 'noep'), now());
    const intake = fakeIntake(() => ({ status: 200, body: JSON.stringify({ reports: [{ feedback_id: 'fb_1', client_id: 'x', created_at: 'c', state: 'fixed', fixed_in: 'v1' }] }) }));
    const [r] = await fb.flush(t.root, { fetch: intake.fetchFn, now });
    assert.deepEqual(r!.outcome, { kind: 'kept', error: 'no feedback endpoint is configured' });
    assert.equal(intake.seen.length, 0);
    const list = await fb.queryStatus(intake.fetchFn, 'https://hub.example.invalid', fb.installKey(t.root));
    assert.equal(list[0]!.state, 'fixed');
    assert.equal(intake.seen[0]!.method, 'GET');
    assert.equal(intake.seen[0]!.installID, fb.installKey(t.root).id);
    assert.throws(() => fb.intakeURL('file:///etc/passwd'), /http or https only/);
  } finally {
    t.done();
  }
});

test('a report another sender already moved is skipped, not an error', T, async () => {
  const t = tmp();
  try {
    const now = () => new Date('2026-12-08T10:00:00Z');
    fb.enqueue(t.root, 'https://hub.example.invalid', fb.reportOf(draft(), 'race'), now());
    const intake = fakeIntake(() => {
      rmSync(join(t.root, fb.OutboxDir, 'race.json'));
      return { status: 201, body: JSON.stringify({ feedback_id: 'fb_1', work_item_slug: 'p#1', merged: false }) };
    });
    assert.deepEqual(await fb.flush(t.root, { fetch: intake.fetchFn, now }), []);
    assert.ok(!existsSync(join(t.root, fb.SentDir, 'race.json')));
  } finally {
    t.done();
  }
});
