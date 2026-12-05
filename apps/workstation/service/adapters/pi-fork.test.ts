import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { forkPiSession, listPiForkAnchors, parsePiSession, PiForkError } from './pi-fork.ts';

const fixture = readFileSync(new URL('fixtures/pi-fork.jsonl', import.meta.url), 'utf8').trimEnd();
const [fixtureHeader, ...records] = fixture.split('\n');
const fixtureId = (JSON.parse(fixtureHeader) as { id: string }).id;
const timestamp = '2026-11-29T14:00:00.000Z';
const row = (id: string, parentId: string | null, content: unknown) => JSON.stringify({
  type: 'message', id, parentId, timestamp, message: { role: 'user', content, timestamp: 1795960800000 },
});

function setup(t: TestContext, entries = records) {
  const root = mkdtempSync(join(tmpdir(), 'station-pi-fork-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = mkdir('project');
  const source = { id: fixtureId, cwd, stateDir: mkdir('source') };
  const destination = { id: randomUUID(), stateDir: mkdir('destination') };
  const sourceFile = join(source.stateDir, `2026-11-29T14-00-00-000Z_${source.id}.jsonl`);
  const header = { type: 'session', version: 3, id: source.id, timestamp, cwd };
  // Pi's SessionManager.open would append a newline to this valid source file.
  const original = Buffer.from([JSON.stringify(header), ...entries].join('\n'));
  writeFileSync(sourceFile, original);
  return { root, mkdir, source, destination, sourceFile, original, header };

  function mkdir(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  }
}

function hasCode(code: PiForkError['code']) {
  return (error: unknown) => error instanceof PiForkError && error.code === code;
}

function nativeFile(path: string) {
  const content = readFileSync(path, 'utf8');
  assert.ok(content.endsWith('\n'));
  const [header, ...lines] = content.slice(0, -1).split('\n');
  return { header: JSON.parse(header), lines };
}

const expectedAnchors = [
  { entryId: '00000001', text: '第一条', imageCount: 0 },
  { entryId: '00000006', text: '看图', imageCount: 1 },
  { entryId: '00000007', text: '', imageCount: 1 },
  { entryId: '00000009', text: 'tail', imageCount: 0 },
];

const inheritedText = [
  { role: 'user', content: [{ type: 'text', text: '第一条' }] },
  { role: 'assistant', content: [{ type: 'text', text: '答复' }] },
];

test('lists only user anchors on the current persisted Pi branch', t => {
  const { source, sourceFile, original } = setup(t);
  assert.deepEqual(listPiForkAnchors(source), expectedAnchors);
  assert.deepEqual(readFileSync(sourceFile), original);
});

test('writes the exact prefix before the native anchor and projects inherited messages without image bytes', t => {
  const { source, destination, sourceFile, original, mkdir } = setup(t);
  const beforeImage = forkPiSession(source, destination, '00000006');
  assert.deepEqual(beforeImage.history, inheritedText);
  assert.deepEqual(nativeFile(beforeImage.sessionFile).lines, [records[0], records[1], records[4]]);

  const beforeImageOnly = forkPiSession(source, { id: randomUUID(), stateDir: mkdir('before-pure') }, '00000007');
  assert.deepEqual(beforeImageOnly.history, [
    ...inheritedText, { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image' }] },
  ]);
  assert.deepEqual(nativeFile(beforeImageOnly.sessionFile).lines, [records[0], records[1], ...records.slice(4, 6)]);

  const afterImages = { id: randomUUID(), stateDir: mkdir('after-images') };
  const result = forkPiSession(source, afterImages, '00000009');
  const native = nativeFile(result.sessionFile);
  assert.deepEqual(native.header, {
    type: 'session', version: 3, id: afterImages.id, cwd: source.cwd,
    timestamp: native.header.timestamp, parentSession: sourceFile,
  });
  assert.ok(Number.isFinite(Date.parse(native.header.timestamp)));
  assert.deepEqual(native.lines, [records[0], records[1], ...records.slice(4, 9)]);
  assert.deepEqual(result.history, [...beforeImageOnly.history, { role: 'user', content: [{ type: 'image' }] }]);
  assert.deepEqual(listPiForkAnchors({ ...afterImages, cwd: source.cwd }), expectedAnchors.slice(0, -1));
  assert.equal(statSync(result.sessionFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(afterImages.stateDir), [`${afterImages.id}.jsonl`]);
  assert.deepEqual(readFileSync(sourceFile), original);
});

test('forks a header-only transcript before the root user anchor', t => {
  const { source, destination, sourceFile, original } = setup(t);
  const child = forkPiSession(source, destination, '00000001');
  const { header, lines } = nativeFile(child.sessionFile);
  assert.equal(header.id, destination.id);
  assert.equal(header.parentSession, sourceFile);
  assert.deepEqual(lines, []);
  assert.deepEqual(child.history, []);
  assert.deepEqual(listPiForkAnchors({ ...destination, cwd: source.cwd }), []);
  assert.deepEqual(readFileSync(sourceFile), original);
});

test('keeps metadata before the first user entry on a new root, ignoring prior roots', t => {
  const { source, destination, sourceFile, original } = setup(t, [
    ...records,
    JSON.stringify({ type: 'thinking_level_change', id: '0000000b', parentId: null, timestamp, thinkingLevel: 'low' }),
    row('0000000c', '0000000b', 'new root'),
  ]);
  assert.deepEqual(listPiForkAnchors(source), [{ entryId: '0000000c', text: 'new root', imageCount: 0 }]);
  const child = forkPiSession(source, destination, '0000000c');
  assert.deepEqual(nativeFile(child.sessionFile).lines.map(line => JSON.parse(line).id), ['0000000b']);
  assert.deepEqual(child.history, []);
  assert.deepEqual(readFileSync(sourceFile), original);
});

test('rejects missing, abandoned and non-user anchors before writing anything', t => {
  const { source, destination, sourceFile, original } = setup(t);
  for (const entryId of ['missing', '00000003', '00000004', '00000002', '00000005', '00000008']) {
    assert.throws(() => forkPiSession(source, destination, entryId), hasCode('anchor-not-found'));
    assert.deepEqual(readdirSync(destination.stateDir), []);
    assert.deepEqual(readFileSync(sourceFile), original);
  }
  rmSync(sourceFile);
  assert.deepEqual(listPiForkAnchors(source), []);
  assert.throws(() => forkPiSession(source, destination, '00000001'), hasCode('source-missing'));
  assert.deepEqual(readdirSync(destination.stateDir), []);
});

test('bounds anchor previews and keeps all text in the native transcript', t => {
  const message = `${'a'.repeat(239)}🐈末尾`;
  const { source, destination } = setup(t, [row('a', null, message), row('b', 'a', 'tail')]);
  assert.deepEqual(listPiForkAnchors(source)[0], { entryId: 'a', text: `${'a'.repeat(239)}…`, imageCount: 0 });
  const child = forkPiSession(source, destination, 'b');
  assert.deepEqual(child.history, [{ role: 'user', content: [{ type: 'text', text: message }] }]);
  assert.equal(nativeFile(child.sessionFile).lines[0], row('a', null, message));
});

test('rejects incompatible headers, malformed records and broken ancestry without repairing the source', t => {
  const { source, destination, sourceFile, header } = setup(t);
  const incompatible = [
    JSON.stringify({ ...header, version: 2 }), JSON.stringify({ ...header, version: 4 }),
    JSON.stringify({ ...header, cwd: '/other' }), JSON.stringify({ ...header, id: randomUUID() }),
    [JSON.stringify(header), records[0], '{"type":"message"'].join('\n'),
    [JSON.stringify(header), records[0], records[0]].join('\n'),
    [JSON.stringify(header), row('orphan', 'unavailable', 'text')].join('\n'),
    [JSON.stringify(header), row('cycle', 'cycle', 'text')].join('\n'),
    [JSON.stringify(header), row('a', null, [{ type: 'image', mimeType: 'image/png' }])].join('\n'),
    [JSON.stringify(header), row('a', null, [{ type: 'image', mimeType: 'image/png', data: '!!!!' }])].join('\n'),
    '', JSON.stringify({ ...header, timestamp: 'never' }), [JSON.stringify(header), JSON.stringify(header)].join('\n'),
    [JSON.stringify(header), JSON.stringify({ type: 'custom', id: 'a', parentId: null })].join('\n'),
    [JSON.stringify(header), JSON.stringify({ type: '', id: 'a', parentId: null, timestamp })].join('\n'),
    [JSON.stringify(header), row('bad id', null, 'text')].join('\n'),
    [JSON.stringify(header), row('a', null, 'text'), JSON.stringify({ type: 'message', id: 'b', parentId: null, timestamp, message: {} }),
      row('c', 'a', 'text')].join('\n'),
  ];
  for (const transcript of incompatible) {
    writeFileSync(sourceFile, transcript);
    assert.throws(() => listPiForkAnchors(source), hasCode('source-incompatible'));
    assert.throws(() => forkPiSession(source, destination, 'a'), hasCode('source-incompatible'));
    assert.equal(readFileSync(sourceFile, 'utf8'), transcript);
    assert.deepEqual(readdirSync(destination.stateDir), []);
  }
});

test('the shared session parser checks the header and ancestry only; the restricted start reads what the fork refuses', () => {
  const header = JSON.stringify({ type: 'session', version: 3, id: fixtureId });
  // The restricted start (pi-restricted.ts) needs no entry timestamps, Pi-shaped ids or message roles.
  const lenient = [header, '', JSON.stringify({ type: 'custom', id: 'root entry', parentId: null }),
    JSON.stringify({ type: '', id: 'b', parentId: 'root entry', message: 'not a record' }),
    JSON.stringify({ type: 'message', id: 'off', parentId: null }), JSON.stringify({ type: 'x', id: 'leaf', parentId: 'b' })].join('\n');
  const { header: parsed, entries, branch } = parsePiSession(lenient);
  assert.equal(parsed.id, fixtureId);
  assert.deepEqual(entries.map(entry => entry.id), ['root entry', 'b', 'off', 'leaf']);
  assert.deepEqual(branch.map(entry => entry.id), ['root entry', 'b', 'leaf']);
  assert.equal(branch[2].line, JSON.stringify({ type: 'x', id: 'leaf', parentId: 'b' }));
  assert.deepEqual(parsePiSession(`${header}\n`).branch, []);
  for (const data of ['', '\n', 'null', JSON.stringify({ type: 'session', version: 2 }), `${header}\n[]`, `${header}\n${header}`,
    `${header}\n{"type":"x","id":"","parentId":null}`, `${header}\n{"type":1,"id":"a","parentId":null}`,
    `${header}\n{"type":"x","id":"a"}`, `${header}\n{"type":"x","id":"a","parentId":"a"}`,
    `${header}\n{"type":"x","id":"a","parentId":null}\n{"type":"x","id":"a","parentId":null}`, `${header}\n{"type":"x"`]) {
    assert.throws(() => parsePiSession(data), JSON.stringify(data));
  }
});

test('rejects ambiguous or symlinked sources and does not overwrite an existing destination', t => {
  const { source, destination, sourceFile, original } = setup(t);
  const second = join(source.stateDir, 'second.jsonl');
  writeFileSync(second, original);
  assert.throws(() => listPiForkAnchors(source), hasCode('source-incompatible'));
  rmSync(sourceFile);
  symlinkSync(second, sourceFile);
  rmSync(second);
  assert.throws(() => listPiForkAnchors(source), hasCode('source-incompatible'));
  rmSync(sourceFile);
  writeFileSync(sourceFile, original);

  assert.throws(() => forkPiSession(source, { ...destination, id: source.id }, '00000001'), hasCode('destination-conflict'));
  assert.throws(() => forkPiSession(source, { ...destination, stateDir: source.stateDir }, '00000001'), hasCode('destination-conflict'));
  const { sessionFile } = forkPiSession(source, destination, '00000001');
  const child = readFileSync(sessionFile);
  assert.throws(() => forkPiSession(source, destination, '00000009'), hasCode('destination-conflict'));
  assert.deepEqual(readFileSync(sessionFile), child);
  assert.deepEqual(readFileSync(sourceFile), original);
});

test('native Pi CLI resumes both prefix and header-only forks by workstation UUID', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 30_000,
}, t => {
  const { root, mkdir, source, sourceFile, original, destination } = setup(t);
  // Pi reads its default ~/.pi/agent, as the station runs it.
  const home = mkdir('home');
  const empty = { id: randomUUID(), stateDir: mkdir('empty') };
  for (const [child, anchor, expectedIds] of [
    [destination, '00000009', ['00000001', '00000002', '00000005', '00000006', '00000007', '00000008', '0000000a']],
    [empty, '00000001', []],
  ] as const) {
    const result = forkPiSession(source, child, anchor);
    const initial = readFileSync(result.sessionFile);
    const cli = spawnSync(process.env.PF_STATION_PI || 'pi', [
      '--mode', 'rpc', '--session-id', child.id, '--session-dir', child.stateDir,
      '--offline', '--no-approve', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates',
    ], {
      cwd: source.cwd, encoding: 'utf8', timeout: 12_000,
      env: { PATH: process.env.PATH, HOME: home, PI_TELEMETRY: '0', XDG_CACHE_HOME: join(root, 'cache') },
      input: '{"id":"state","type":"get_state"}\n{"id":"entries","type":"get_entries"}\n',
    });
    assert.ifError(cli.error);
    assert.equal(cli.status, 0, cli.stderr);
    const responses = cli.stdout.trim().split('\n').map(line => JSON.parse(line));
    const state = responses.find(response => response.id === 'state');
    assert.equal(state?.data?.sessionId, child.id);
    assert.equal(state?.data?.sessionFile, result.sessionFile);
    const entries = responses.find(response => response.id === 'entries');
    assert.equal(entries?.success, true);
    const resumed = entries.data.entries as { id: string; type: string; parentId: string | null }[];
    assert.deepEqual(resumed.slice(0, expectedIds.length).map(entry => entry.id), expectedIds);
    let leaf: string | null = expectedIds.at(-1) ?? null;
    // Pi can append missing model/thinking settings during startup, before prompting.
    for (const entry of resumed.slice(expectedIds.length)) {
      assert.ok(entry.type === 'model_change' || entry.type === 'thinking_level_change');
      assert.equal(entry.parentId, leaf);
      leaf = entry.id;
    }
    assert.equal(entries.data.leafId, leaf);
    assert.deepEqual(readFileSync(result.sessionFile).subarray(0, initial.length), initial);
  }
  assert.deepEqual(readFileSync(sourceFile), original);
});
