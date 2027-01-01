import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hasNews, type AutomationChange, type AutomationText, type ShareOrigin, type ShareRow } from '@polyforge/contract';
import { createEventStore } from '../src/events.ts';
import { createAutomations } from '../src/service.ts';
import { waitFor } from './helpers.ts';

const owner = { kind: 'user' } as const;

function originOf(overrides: Partial<ShareOrigin> = {}): ShareOrigin {
  return {
    hub: 'team',
    user: 'usr_a',
    item: 'pr-watch',
    by: '小满',
    version: '20261230.1',
    at: '2026-12-30T08:00:00Z',
    hash: 'hash-v1',
    ...overrides,
  };
}

function rowOf(origin: ShareOrigin, overrides: Partial<ShareRow> = {}): ShareRow {
  return {
    hub: origin.hub,
    kind: 'automation',
    user_id: origin.user,
    user_name: origin.by,
    item: origin.item,
    name: 'PR 巡检',
    note: '每分钟查待评审 PR',
    version: origin.version,
    hash: origin.hash,
    shared_at: origin.at,
    mine: false,
    removable: false,
    ...overrides,
  };
}

function sampleContent(overrides: Partial<AutomationText> = {}): AutomationText {
  return {
    name: 'PR 巡检',
    note: '每分钟查待评审 PR',
    script: 'console.log("watch v1");\n',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    topics: ['github.review'],
    timeoutMinutes: 15,
    ...overrides,
  };
}

const minuteOf = (iso: string) => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

function world(t: TestContext, now = '2026-12-31T10:00:00') {
  const root = mkdtempSync(join(tmpdir(), 'shared-automations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  const open = () => {
    const events = createEventStore(state, { now: () => Date.now() });
    return createAutomations<typeof owner>({ state, events, now: () => Date.now() });
  };
  let host = open();

  return {
    root, state,
    get shares() { return host.shares; },
    read: () => host.read(),
    row: (id: string) => host.read().automations.find(item => item.id === id)!,
    draft: (id: string) => host.read().drafts.find(item => item.id === id)!,
    versions: (id: string) => host.versions(id),
    act: (input: AutomationChange) => host.change(owner, input),
    scriptFile: (id: string) => join(state, 'automations', id, 'main.ts'),
    restart() { host = open(); },
    async createOwn(slug: string, text: AutomationText) {
      const id = (await this.act({ action: 'draft' })).saved!;
      await this.act({ action: 'draft-change', id, slug, ...text });
      await this.act({ action: 'draft-save', id });
    },
  };
}

test('published automation versions cannot be overwritten while unpublished versions still can', async t => {
  const w = world(t);
  await w.createOwn('pr-watch', sampleContent());

  await w.act({ action: 'draft', id: 'pr-watch' });
  await w.act({ action: 'draft-change', id: 'pr-watch', script: 'console.log("overwrite v1");\n' });
  assert.deepEqual(w.draft('pr-watch').save, { next: '20261231.2', overwrite: '20261231.1' });
  await w.act({ action: 'draft-save', id: 'pr-watch', overwrite: true });

  const taken = await w.shares.take('pr-watch', '20261231.1');
  assert.deepEqual(taken, {
    item: 'pr-watch',
    name: 'PR 巡检',
    note: '每分钟查待评审 PR',
    version: '20261231.1',
    content: sampleContent({ script: 'console.log("overwrite v1");\n' }),
  });

  await w.shares.mark('pr-watch', '20261231.1', { hub: 'team', hash: 'h1' });
  await w.shares.mark('pr-watch', '20261231.1', { hub: 'team', hash: 'h1' });
  assert.deepEqual(w.versions('pr-watch').versions[0]!.shared, [{ hub: 'team', hash: 'h1' }]);
  assert.deepEqual(w.row('pr-watch').shared, [{ hub: 'team', hash: 'h1' }]);

  await w.act({ action: 'draft', id: 'pr-watch' });
  await w.act({ action: 'draft-change', id: 'pr-watch', script: 'console.log("v2");\n' });
  assert.deepEqual(w.draft('pr-watch').save, { next: '20261231.2' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'pr-watch', overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: 'pr-watch' });

  await w.act({ action: 'draft', id: 'pr-watch' });
  await w.act({ action: 'draft-change', id: 'pr-watch', script: 'console.log("v2 edit");\n' });
  assert.deepEqual(w.draft('pr-watch').save, { next: '20261231.3', overwrite: '20261231.2' });
  await w.act({ action: 'draft-save', id: 'pr-watch', overwrite: true });
  assert.equal(w.row('pr-watch').script, 'console.log("v2 edit");\n');

  await assert.rejects(w.shares.take('missing', '20261231.1'), { httpStatus: 404 });
  await assert.rejects(w.shares.take('pr-watch', '20990101.1'), { httpStatus: 404 });
  await assert.rejects(w.shares.mark('missing', '20261231.1', { hub: 'team', hash: 'h' }), { httpStatus: 404 });
});

test('installed automation defaults to disabled, checks duplicates by slug, and supports compare, keep, adopt, restart and delete', async t => {
  const w = world(t);
  const origin1 = originOf();
  const content1 = sampleContent();

  const installed = await w.shares.install({ content: content1, origin: origin1 });
  assert.equal(installed.id, 'pr-watch');
  assert.deepEqual(await w.shares.origin('pr-watch'), origin1);

  const row1 = w.row('pr-watch');
  assert.equal(row1.enabled, false);
  assert.equal(row1.nextAt, undefined);
  assert.equal(row1.version, undefined);
  assert.deepEqual(row1.origin, origin1);
  assert.equal(row1.script, content1.script);
  assert.equal(readFileSync(w.scriptFile('pr-watch'), 'utf8'), content1.script);
  assert.deepEqual(w.versions('pr-watch').versions, []);
  assert.deepEqual(w.versions('pr-watch').official, { at: minuteOf('2026-12-30T08:00:00Z'), text: content1 });

  const isTaken = (error: unknown) => {
    const err = error as { httpStatus?: number; extra?: { toJSON(): { reason?: string } } };
    return err.httpStatus === 409 && err.extra?.toJSON().reason === 'taken';
  };
  await assert.rejects(
    w.shares.install({ content: content1, origin: originOf({ user: 'usr_b' }) }),
    isTaken,
  );
  const renamed = await w.shares.install(
    { content: content1, origin: originOf({ user: 'usr_b' }) },
    'pr-watch-2',
  );
  assert.equal(renamed.id, 'pr-watch-2');
  assert.equal(w.row('pr-watch-2').enabled, false);
  assert.equal(w.row('pr-watch-2').name, 'PR 巡检');

  const beforeBad = readFileSync(join(w.state, 'automations.json'), 'utf8');
  await assert.rejects(
    w.shares.install({ content: content1, origin: originOf({ item: 'Bad_Slug' }) }),
    { httpStatus: 400 },
  );
  await assert.rejects(
    w.shares.install({ content: { name: 'Bad', script: '', schedule: { kind: 'continuous' } }, origin: originOf({ item: 'bad-body' }) }),
    { httpStatus: 400 },
  );
  assert.equal(readFileSync(join(w.state, 'automations.json'), 'utf8'), beforeBad);

  await w.restart();
  assert.equal(w.row('pr-watch').enabled, false);
  assert.deepEqual(w.row('pr-watch').origin, origin1);

  await w.act({ action: 'draft', id: 'pr-watch' });
  await w.act({ action: 'draft-change', id: 'pr-watch', script: 'console.log("my local edit");\n' });
  assert.deepEqual(w.draft('pr-watch').save, { next: '20261231.1' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'pr-watch', overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: 'pr-watch' });
  assert.equal(w.row('pr-watch').version, '20261231.1');

  const content2 = sampleContent({ script: 'console.log("watch v2");\n', schedule: { kind: 'repeat', everyMinutes: 10 } });
  const origin2 = originOf({ version: '20261231.2', at: '2026-12-31T09:00:00Z', hash: 'hash-v2' });
  const diff = await w.shares.compare('pr-watch', content2);
  assert.deepEqual(diff.news.map(({ part }) => part), ['schedule', 'script']);
  assert.deepEqual(diff.mine.map(({ part }) => part), ['schedule', 'script']);

  await w.shares.keep('pr-watch', 'hash-v2');
  assert.equal(hasNews('automation', w.row('pr-watch').origin, [rowOf(origin2)]), undefined);
  assert.equal(hasNews('automation', w.row('pr-watch').origin, [rowOf(originOf({ hash: 'hash-v3' }))])?.hash, 'hash-v3');

  await w.shares.adopt('pr-watch', content2, origin2);
  assert.equal(w.row('pr-watch').version, undefined);
  assert.equal(w.row('pr-watch').enabled, false);
  assert.equal(w.row('pr-watch').script, content2.script);
  assert.deepEqual(w.row('pr-watch').origin, origin2);
  assert.equal(readFileSync(w.scriptFile('pr-watch'), 'utf8'), content2.script);
  assert.deepEqual(w.versions('pr-watch').versions.map(({ version }) => version), ['20261231.1']);

  await w.act({ action: 'enable', id: 'pr-watch' });
  const beforeNext = w.row('pr-watch').nextAt;
  assert.equal(typeof beforeNext, 'number');
  const content3 = sampleContent({ script: 'console.log("watch v3");\n', schedule: { kind: 'repeat', everyMinutes: 30 } });
  const origin3 = originOf({ version: '20261231.3', at: '2026-12-31T10:00:00Z', hash: 'hash-v3' });
  await w.shares.adopt('pr-watch', content3, origin3);
  assert.equal(w.row('pr-watch').enabled, true);
  assert.equal(w.row('pr-watch').script, content3.script);
  assert.notEqual(w.row('pr-watch').nextAt, beforeNext);
  assert.equal(readFileSync(w.scriptFile('pr-watch'), 'utf8'), content3.script);

  await w.act({ action: 'delete', id: 'pr-watch' });
  assert.equal(w.read().automations.find(item => item.id === 'pr-watch'), undefined);
  assert.equal(existsSync(w.scriptFile('pr-watch')), false);

  await w.createOwn('own-only', sampleContent());
  await assert.rejects(w.shares.compare('own-only', content1), { httpStatus: 409 });
  await assert.rejects(w.shares.adopt('own-only', content1, origin1), { httpStatus: 409 });
  await assert.rejects(w.shares.keep('own-only', 'h2'), { httpStatus: 409 });
});

test('changing a running continuous automation to once via adopt or draft-save keeps it enabled for the once time', async t => {
  const root = mkdtempSync(join(tmpdir(), 'auto-cont-to-once-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  let clock = Date.UTC(2027, 0, 1, 10, 0, 0);
  const events = createEventStore(state, { now: () => clock });
  const service = createAutomations<typeof owner>({
    state,
    events,
    now: () => clock,
    timing: { tickMs: 60_000 },
  });
  await service.start({ socket: join(root, 'unused.sock'), configDir: root });
  t.after(() => service.stop());

  const longRun = 'const timer = setInterval(() => {}, 1000); process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });\n';
  const onceAt = '2027-01-01 11:00';
  const expectedNext = Date.UTC(2027, 0, 1, 11, 0, 0);

  await service.shares.install({
    content: sampleContent({ schedule: { kind: 'continuous' }, script: longRun }),
    origin: originOf({ item: 'by-adopt' }),
  });
  await service.change(owner, { action: 'enable', id: 'by-adopt' });
  await waitFor(() => service.read().automations.find(a => a.id === 'by-adopt')?.running === true);

  await service.shares.adopt(
    'by-adopt',
    sampleContent({ schedule: { kind: 'once', at: onceAt, zone: 'UTC' }, script: 'console.log("once ran");\n' }),
    originOf({ item: 'by-adopt', version: '20270101.2', hash: 'h-once' }),
  );
  const adopted = service.read().automations.find(a => a.id === 'by-adopt')!;
  assert.equal(adopted.enabled, true);
  assert.equal(adopted.running, false);
  assert.equal(adopted.nextAt, expectedNext);

  const opened = (await service.change(owner, { action: 'draft' })).saved!;
  await service.change(owner, {
    action: 'draft-change',
    id: opened,
    slug: 'by-save',
    ...sampleContent({ schedule: { kind: 'continuous' }, script: longRun }),
  });
  await service.change(owner, { action: 'draft-save', id: opened });
  await service.change(owner, { action: 'enable', id: 'by-save' });
  await waitFor(() => service.read().automations.find(a => a.id === 'by-save')?.running === true);

  await service.change(owner, { action: 'draft', id: 'by-save' });
  await service.change(owner, {
    action: 'draft-change',
    id: 'by-save',
    schedule: { kind: 'once', at: onceAt, zone: 'UTC' },
    script: 'console.log("saved once");\n',
  });
  await service.change(owner, { action: 'draft-save', id: 'by-save' });
  const savedRow = service.read().automations.find(a => a.id === 'by-save')!;
  assert.equal(savedRow.enabled, true);
  assert.equal(savedRow.running, false);
  assert.equal(savedRow.nextAt, expectedNext);

  clock = expectedNext;
  await service.tick(clock);
  await waitFor(() => {
    const a = service.read().automations.find(item => item.id === 'by-adopt');
    const b = service.read().automations.find(item => item.id === 'by-save');
    return a?.enabled === false && a.lastRun?.status === 'ok' && b?.enabled === false && b.lastRun?.status === 'ok';
  });
});

test('restarting after a crash between saving a new schedule and updating state recomputes nextAt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'auto-crash-reconcile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  let clock = Date.UTC(2027, 0, 1, 10, 0, 0);

  const open = () => createAutomations<typeof owner>({
    state,
    events: createEventStore(state, { now: () => clock }),
    now: () => clock,
    timing: { tickMs: 60_000 },
  });

  const first = open();
  await first.shares.install({
    content: sampleContent({ schedule: { kind: 'repeat', everyMinutes: 1 }, script: 'console.log("old");\n' }),
    origin: originOf({ item: 'reconcile-me' }),
  });
  await first.change(owner, { action: 'enable', id: 'reconcile-me' });
  assert.equal(first.read().automations.find(a => a.id === 'reconcile-me')?.nextAt, Date.UTC(2027, 0, 1, 10, 1, 0));

  const savedFile = join(state, 'automations.json');
  const raw = JSON.parse(readFileSync(savedFile, 'utf8'));
  raw['reconcile-me'].official.schedule = { kind: 'once', at: '2027-01-01 12:00', zone: 'UTC' };
  raw['reconcile-me'].official.script = 'console.log("new once");\n';
  writeFileSync(savedFile, `${JSON.stringify(raw, null, 2)}\n`);

  clock = Date.UTC(2027, 0, 1, 10, 2, 0);
  const second = open();
  await second.start({ socket: join(root, 'unused.sock'), configDir: root });
  t.after(() => second.stop());

  const row = second.read().automations.find(a => a.id === 'reconcile-me')!;
  assert.equal(row.enabled, true);
  assert.equal(row.nextAt, Date.UTC(2027, 0, 1, 12, 0, 0));
  assert.equal(row.runs?.length ?? 0, 0);
});

test('changing a running once automation to repeat or continuous keeps the new schedule active after the old run finishes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'auto-once-to-other-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  let clock = Date.UTC(2027, 0, 1, 10, 0, 0);
  const service = createAutomations<typeof owner>({
    state,
    events: createEventStore(state, { now: () => clock }),
    now: () => clock,
    timing: { tickMs: 60_000 },
  });
  await service.start({ socket: join(root, 'unused.sock'), configDir: root });
  t.after(() => service.stop());

  const releaseRepeat = join(root, 'release-repeat.flag');
  const waitScript = (flag: string) => [
    "import { existsSync } from 'node:fs';",
    `const t = setInterval(() => { if (existsSync(${JSON.stringify(flag)})) { clearInterval(t); process.exit(0); } }, 20);`,
    "process.on('SIGTERM', () => { clearInterval(t); process.exit(0); });",
  ].join('\n');

  await service.shares.install({
    content: sampleContent({ schedule: { kind: 'once', at: '2027-01-01 10:00', zone: 'UTC' }, script: waitScript(releaseRepeat) }),
    origin: originOf({ item: 'once-to-repeat' }),
  });
  await service.change(owner, { action: 'enable', id: 'once-to-repeat' });
  await service.tick(clock);
  await waitFor(() => service.read().automations.find(a => a.id === 'once-to-repeat')?.running === true);

  await service.change(owner, { action: 'draft', id: 'once-to-repeat' });
  await service.change(owner, {
    action: 'draft-change',
    id: 'once-to-repeat',
    schedule: { kind: 'repeat', everyMinutes: 5 },
    script: 'console.log("repeat tick");\n',
  });
  await service.change(owner, { action: 'draft-save', id: 'once-to-repeat' });
  writeFileSync(releaseRepeat, 'go');
  await waitFor(() => service.read().automations.find(a => a.id === 'once-to-repeat')?.running === false);

  const afterRepeat = service.read().automations.find(a => a.id === 'once-to-repeat')!;
  assert.equal(afterRepeat.enabled, true);
  assert.equal(afterRepeat.nextAt, Date.UTC(2027, 0, 1, 10, 5, 0));
  clock = Date.UTC(2027, 0, 1, 10, 5, 0);
  await service.tick(clock);
  await waitFor(() => (service.read().automations.find(a => a.id === 'once-to-repeat')?.runs?.length ?? 0) >= 2);
  assert.equal(service.read().automations.find(a => a.id === 'once-to-repeat')?.enabled, true);

  const releaseCont = join(root, 'release-cont.flag');
  const contStarted = join(root, 'cont-started.flag');
  const contScript = [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(contStarted)}, '1');`,
    "const t = setInterval(() => {}, 1000);",
    "process.on('SIGTERM', () => { clearInterval(t); process.exit(0); });",
  ].join('\n');

  await service.shares.install({
    content: sampleContent({ schedule: { kind: 'once', at: '2027-01-01 10:05', zone: 'UTC' }, script: waitScript(releaseCont) }),
    origin: originOf({ item: 'once-to-cont' }),
  });
  await service.change(owner, { action: 'enable', id: 'once-to-cont' });
  await service.tick(clock);
  await waitFor(() => service.read().automations.find(a => a.id === 'once-to-cont')?.running === true);

  await service.change(owner, { action: 'draft', id: 'once-to-cont' });
  await service.change(owner, {
    action: 'draft-change',
    id: 'once-to-cont',
    schedule: { kind: 'continuous' },
    script: contScript,
  });
  await service.change(owner, { action: 'draft-save', id: 'once-to-cont' });
  await waitFor(() => existsSync(contStarted));
  const afterCont = service.read().automations.find(a => a.id === 'once-to-cont')!;
  assert.equal(afterCont.enabled, true);
  assert.equal(afterCont.running, true);
});

test('killing a host while a repeat run is in flight after changing to a future once keeps once enabled and runs it on time', async t => {
  const root = mkdtempSync(join(tmpdir(), 'auto-repeat-to-once-crash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { recursive: true });
  let clock = Date.UTC(2027, 0, 1, 10, 0, 0);

  const open = () => createAutomations<typeof owner>({
    state,
    events: createEventStore(state, { now: () => clock }),
    now: () => clock,
    timing: { tickMs: 60_000 },
  });

  const first = open();
  await first.start({ socket: join(root, 'unused.sock'), configDir: root });
  const startedFlag = join(root, 'repeat-started.flag');
  const longRepeat = [
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(startedFlag)}, '1');`,
    "setInterval(() => {}, 10_000);",
  ].join('\n');

  await first.shares.install({
    content: sampleContent({ schedule: { kind: 'repeat', everyMinutes: 1 }, script: longRepeat }),
    origin: originOf({ item: 'rep-to-once' }),
  });
  await first.change(owner, { action: 'enable', id: 'rep-to-once' });
  clock = Date.UTC(2027, 0, 1, 10, 1, 0);
  await first.tick(clock);
  await waitFor(() => existsSync(startedFlag));

  const onceRanFlag = join(root, 'once-ran.flag');
  const onceScript = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(onceRanFlag)}, '1');\n`;
  await first.change(owner, { action: 'draft', id: 'rep-to-once' });
  await first.change(owner, {
    action: 'draft-change',
    id: 'rep-to-once',
    schedule: { kind: 'once', at: '2027-01-01 12:00', zone: 'UTC' },
    script: onceScript,
  });
  await first.change(owner, { action: 'draft-save', id: 'rep-to-once' });

  const runningBeforeCrash = JSON.parse(readFileSync(join(state, 'automation-running.json'), 'utf8'));
  const runningEntries = Object.values(runningBeforeCrash) as Array<{ pid: number; schedule?: { kind: string } }>;
  assert.equal(runningEntries.length, 1);
  assert.equal(runningEntries[0]!.schedule?.kind, 'repeat');

  clock = Date.UTC(2027, 0, 1, 10, 2, 0);
  const second = open();
  await second.start({ socket: join(root, 'unused2.sock'), configDir: root });
  t.after(async () => {
    await second.stop();
    await first.stop();
  });

  const afterRestart = second.read().automations.find(a => a.id === 'rep-to-once')!;
  assert.equal(afterRestart.enabled, true);
  assert.equal(afterRestart.nextAt, Date.UTC(2027, 0, 1, 12, 0, 0));
  assert.equal(afterRestart.lastRun?.status, 'restarted');

  clock = Date.UTC(2027, 0, 1, 12, 0, 0);
  await second.tick(clock);
  await waitFor(() => existsSync(onceRanFlag));
  await waitFor(() => second.read().automations.find(a => a.id === 'rep-to-once')?.enabled === false);
  assert.equal(second.read().automations.find(a => a.id === 'rep-to-once')?.lastRun?.status, 'ok');
});
