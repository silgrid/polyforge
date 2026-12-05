// carries: claude-fork.ts fixtures/claude-fork.jsonl
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claude } from './fixtures/claude-adapter.ts';
import { ClaudeForkError, forkClaudeSession, listClaudeForkEntries, locateClaudeResumeTranscript } from './claude-fork.ts';

const fixture = new URL('./fixtures/claude-fork.jsonl', import.meta.url);
const executableFixture = new URL('./fixtures/claude.mjs', import.meta.url);
const recordings = new URL('../../../../test/fixtures/transcripts/', import.meta.url);
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const parse = (text: string | Buffer) => text.toString().trim().split('\n').map(line => JSON.parse(line));
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const failure = (code: ClaudeForkError['code']) => (error: unknown) => error instanceof ClaudeForkError && error.code === code;

async function setup(t: TestContext, resume = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pf-claude-fork-'));
  const cwd = join(root, 'working tree');
  // Claude's configuration is the default ~/.claude of the station's HOME.
  const home = join(root, 'home');
  const config = join(home, '.claude');
  const project = join(config, 'projects', 'opaque-fixture-project-name');
  const sourceId = randomUUID();
  const source = { id: sourceId, cwd, stateDir: join(root, resume ? sourceId : 'source', 'runtime') };
  const destination = { id: randomUUID(), stateDir: join(root, 'destination', 'runtime') };
  const sourceFile = join(project, `${source.id}.jsonl`);
  const destinationFile = join(project, `${destination.id}.jsonl`);
  const log = join(root, 'cli.jsonl');
  const executable = join(root, 'claude.mjs');
  const env = {
    HOME: home,
    PF_STATION_CLAUDE: executable,
    PF_STATION_CLAUDE_FIXTURE_LOG: log,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  };
  const prior = Object.keys(env).map(key => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  await mkdir(project, { recursive: true });
  await mkdir(cwd, { mode: 0o700 });
  await mkdir(source.stateDir, { recursive: true, mode: 0o700 });
  await mkdir(destination.stateDir, { recursive: true });
  const projection = join(dirname(source.stateDir), 'history.jsonl');
  const projectionBytes = Buffer.from('{"id":"workstation-row","message":{"role":"user","content":[{"type":"text","text":"第一问\\n原样"}]}}\n');
  await writeFile(projection, projectionBytes);
  const native = (await readFile(fixture, 'utf8')).replaceAll('@SESSION@', source.id).replaceAll('@CWD@', cwd);
  await writeFile(sourceFile, native);
  return {
    source, sourceFile, config, project, destination, destinationFile, native, projection, projectionBytes,
    async launchDestination() {
      await copyFile(executableFixture, executable);
      await chmod(executable, 0o700);
      const { promise, resolve: onExit } = Promise.withResolvers<Error | undefined>();
      const runtime = await claude.start({ ...destination, cwd, access: undefined, onEvent() {}, onExit });
      runtime.close();
      assert.equal(await promise, undefined);
      return parse(await readFile(log)).find(row => row.kind === 'launch');
    },
    async useRecording(name: string) {
      const rows = parse(await readFile(new URL(`${name}/transcript.jsonl`, recordings)));
      for (const row of rows) {
        if (Object.hasOwn(row, 'sessionId')) row.sessionId = source.id;
        if (Object.hasOwn(row, 'cwd')) row.cwd = cwd;
      }
      await writeFile(sourceFile, jsonl(rows));
      return rows;
    },
  };
}

test('fork retains only active native ancestors and the existing adapter resumes their new UUID', { timeout: 10_000 }, async t => {
  const h = await setup(t);
  const sourceBytes = await readFile(h.sourceFile);
  assert.deepEqual(await listClaudeForkEntries(h.source), [
    { entryId: id(2), content: [{ type: 'text', text: '第一问\n原样' }] },
    { entryId: id(6), content: [{ type: 'image' }] },
    { entryId: id(12), content: [{ type: 'text', text: 'branch here' }] },
  ]);
  for (const entry of [3, 4, 7, 8, 10]) {
    await assert.rejects(forkClaudeSession(h.source, h.destination, id(entry)), failure('invalid-entry'));
  }
  assert.deepEqual(await forkClaudeSession(h.source, h.destination, id(12)), { transcriptPath: h.destinationFile });
  const expected = parse(sourceBytes).filter(row => [1, 2, 3, 6, 7, 9, 10, 11].some(n => id(n) === row.uuid))
    .map(row => ({ ...row, sessionId: h.destination.id }));
  assert.deepEqual(parse(await readFile(h.destinationFile)), expected);
  assert.equal(expected.find(row => row.uuid === id(10)).message.content[0].content, `quoted session ${h.source.id}`);
  assert.equal((await stat(h.destinationFile)).mode & 0o777, 0o600);
  const launch = await h.launchDestination();
  assert.deepEqual(launch.args.slice(-2), ['--resume', h.destination.id]);
  assert.deepEqual(launch.resumedHistory, expected);
  assert.deepEqual(await readFile(h.sourceFile), sourceBytes);
  assert.deepEqual(await readFile(h.projection), h.projectionBytes);
  assert.deepEqual(await readdir(h.source.stateDir), []);
  assert.deepEqual(await readdir(h.destination.stateDir), []);
});

test('first prompt with preceding startup bookkeeping launches fresh without a destination transcript', { timeout: 10_000 }, async t => {
  const h = await setup(t);
  assert.deepEqual(await forkClaudeSession(h.source, h.destination, id(2)), { transcriptPath: null });
  await assert.rejects(stat(h.destinationFile), { code: 'ENOENT' });
  const launch = await h.launchDestination();
  assert.deepEqual(launch.args.slice(-2), ['--session-id', h.destination.id]);
  assert.deepEqual(launch.resumedHistory, []);
  assert.equal(await readFile(h.sourceFile, 'utf8'), h.native);
});

test('an explicit rewind checkpoint selects its chain even after another branch was written', async t => {
  const h = await setup(t);
  const rows = parse(h.native);
  rows.push({ type: 'last-prompt', leafUuid: id(5), sessionId: h.source.id, explicit: true });
  await writeFile(h.sourceFile, jsonl(rows));
  assert.deepEqual((await listClaudeForkEntries(h.source)).map(row => row.entryId), [id(2), id(4)]);
  await assert.rejects(forkClaudeSession(h.source, h.destination, id(12)), failure('invalid-entry'));
  await forkClaudeSession(h.source, h.destination, id(4));
  assert.deepEqual(parse(await readFile(h.destinationFile)).map(row => row.uuid), [id(1), id(2), id(3), id(15)]);
});

test('native recordings preserve queued-turn text and image blocks in workstation shape', async t => {
  const h = await setup(t);
  const queued = await h.useRecording('claude-2.1.319/steer-queued');
  const users = queued.filter(row => row.type === 'user');
  assert.deepEqual(await listClaudeForkEntries(h.source), users.map(row => ({
    entryId: row.uuid, content: [{ type: 'text', text: row.message.content }],
  })));
  await forkClaudeSession(h.source, h.destination, users[1].uuid);
  assert.deepEqual(parse(await readFile(h.destinationFile)).map(row => row.type), ['user', 'assistant']);
  const image = await h.useRecording('claude-2.1.312/image');
  const prompt = image.find(row => row.type === 'user');
  assert.deepEqual(await listClaudeForkEntries(h.source), [{
    entryId: prompt.uuid, content: [{ type: 'text', text: prompt.message.content[0].text }, { type: 'image' }],
  }]);
  await h.useRecording('claude-2.1.319/steer-absorbed');
  assert.equal((await listClaudeForkEntries(h.source)).length, 1);
});

test('fork refuses open calls, non-ancestral tool results, and subagent or background state', async t => {
  const h = await setup(t);
  const edits: ((rows: ReturnType<typeof parse>) => void)[] = [
    rows => { rows.find(row => row.uuid === id(12)).parentUuid = id(9); },
    rows => { rows.find(row => row.uuid === id(11)).parentUuid = id(9); },
    rows => { rows.find(row => row.uuid === id(10)).message.content[0].tool_use_id = 'unknown-call'; },
    rows => { rows.find(row => row.uuid === id(9)).message.content[0].name = 'Agent'; },
    rows => { rows.find(row => row.uuid === id(10)).toolUseResult = { agentId: 'some-sidecar' }; },
  ];
  for (const edit of edits) {
    const rows = parse(h.native);
    edit(rows);
    await writeFile(h.sourceFile, jsonl(rows));
    await assert.rejects(forkClaudeSession(h.source, h.destination, id(12)), failure('unsafe-prefix'));
    await assert.rejects(stat(h.destinationFile), { code: 'ENOENT' });
  }
  const background = await h.useRecording('claude-2.1.319/absorbed-notification');
  const last = background.filter(row => row.type === 'user').at(-1);
  await assert.rejects(forkClaudeSession(h.source, h.destination, last.uuid), failure('unsafe-prefix'));
});

test('compaction needs complete lineage and keeps its boundary and hidden summary when available', async t => {
  const h = await setup(t);
  const rows = parse(h.native);
  const at = rows.findIndex(row => row.uuid === id(12));
  const base = { sessionId: h.source.id, cwd: h.source.cwd, isSidechain: false };
  rows.splice(at, 0,
    { ...base, type: 'system', subtype: 'compact_boundary', uuid: id(13), parentUuid: null, logicalParentUuid: id(11) },
    { ...base, type: 'user', uuid: id(14), parentUuid: id(13), isCompactSummary: true, message: { role: 'user', content: 'summary' } },
  );
  rows[at + 2].parentUuid = id(14);
  await writeFile(h.sourceFile, jsonl(rows));
  assert.deepEqual((await listClaudeForkEntries(h.source)).map(row => row.entryId), [id(2), id(6), id(12)]);
  await forkClaudeSession(h.source, h.destination, id(12));
  assert.deepEqual(parse(await readFile(h.destinationFile)).slice(-2).map(row => row.uuid), [id(13), id(14)]);
  await h.useRecording('claude-2.1.312/compact');
  await assert.rejects(listClaudeForkEntries(h.source), failure('invalid-transcript'));
});

test('refuses malformed JSONL, mismatched ownership, ambiguous project matches and symlinks', async t => {
  const h = await setup(t);
  assert.deepEqual(await listClaudeForkEntries({ ...h.source, id: randomUUID() }), []);
  await assert.rejects(forkClaudeSession({ ...h.source, id: randomUUID() }, h.destination, id(2)), failure('invalid-entry'));
  await assert.rejects(listClaudeForkEntries({ ...h.source, id: '../elsewhere' }), failure('invalid-input'));
  await writeFile(h.sourceFile, h.native + '{"type":');
  await assert.rejects(listClaudeForkEntries(h.source), failure('invalid-transcript'));
  await writeFile(h.sourceFile, h.native.replace(h.source.cwd, '/wrong/cwd'));
  await assert.rejects(forkClaudeSession(h.source, h.destination, id(2)), failure('invalid-transcript'));
  await writeFile(h.sourceFile, h.native.replace(h.source.id, randomUUID()));
  await assert.rejects(listClaudeForkEntries(h.source), failure('invalid-transcript'));
  await writeFile(h.sourceFile, h.native);
  const second = join(h.config, 'projects', 'different-project');
  await mkdir(second);
  await writeFile(join(second, `${h.source.id}.jsonl`), h.native);
  await assert.rejects(listClaudeForkEntries(h.source), failure('invalid-transcript'));
  await rm(second, { recursive: true });
  await rm(h.sourceFile);
  await symlink(h.projection, h.sourceFile);
  await assert.rejects(listClaudeForkEntries(h.source), failure('invalid-transcript'));
  assert.deepEqual(await readFile(h.projection), h.projectionBytes);
});

test('restricted resume accepts only an authoritative transcript outside the project', async t => {
  const h = await setup(t, true);
  assert.equal(await locateClaudeResumeTranscript(h.source, h.config), h.sourceFile);
  const privateCwd = join(h.source.stateDir, 'claude-restricted-A1B2C3', 'cwd');
  const rows = parse(h.native);
  const later = rows.find(row => row.uuid === id(6));
  later.cwd = privateCwd;
  await writeFile(h.sourceFile, jsonl(rows));
  assert.equal(await locateClaudeResumeTranscript(h.source, h.config), h.sourceFile);
  await forkClaudeSession(h.source, h.destination, id(12));
  assert(parse(await readFile(h.destinationFile)).every(row => row.cwd === h.source.cwd));

  later.cwd = join(dirname(h.source.stateDir), 'claude-restricted-A1B2C3', 'cwd');
  await writeFile(h.sourceFile, jsonl(rows));
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.config), /authorized session and cwd/);
  await writeFile(h.sourceFile, h.native.replace(h.source.id, randomUUID()));
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.config), /different session ID/);
  await writeFile(h.sourceFile, h.native);
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.source.cwd), /outside the authorized project/);
  await assert.rejects(locateClaudeResumeTranscript({ ...h.source, stateDir: h.destination.stateDir }, h.config), /runtime directory/);

  const another = join(h.config, 'projects', 'another-project');
  await mkdir(another);
  await writeFile(join(another, `${h.source.id}.jsonl`), h.native);
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.config), /unique regular file/);
  await rm(another, { recursive: true });
  const alias = join(h.project, 'native-link.jsonl');
  await link(h.sourceFile, alias);
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.config), /single-link/);
  await rm(alias);
  await rm(h.sourceFile);
  await symlink(h.projection, h.sourceFile);
  await assert.rejects(locateClaudeResumeTranscript(h.source, h.config), /unique regular file/);
  assert.deepEqual(await readFile(h.projection), h.projectionBytes);
});

test('destination UUIDs are reserved across projects and publication never overwrites a competing file', async t => {
  const h = await setup(t);
  await assert.rejects(forkClaudeSession(h.source, h.source, id(2)), failure('invalid-input'));
  const other = join(h.config, 'projects', 'other-project');
  await mkdir(other);
  const otherFile = join(other, `${h.destination.id}.jsonl`);
  await writeFile(otherFile, 'existing');
  await assert.rejects(forkClaudeSession(h.source, h.destination, id(2)), failure('destination-exists'));
  assert.equal(await readFile(otherFile, 'utf8'), 'existing');
  await rm(otherFile);
  const results = await Promise.allSettled([id(6), id(12)].map(entry => forkClaudeSession(h.source, h.destination, entry)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected && failure('destination-exists')(rejected.reason));
  assert.ok([3, 8].includes(parse(await readFile(h.destinationFile)).length));
  assert.deepEqual((await readdir(h.project)).sort(), [`${h.source.id}.jsonl`, `${h.destination.id}.jsonl`].sort());
});
