// carries: apps/desktop/test/failure-evidence-reporter.mjs, apps/desktop/test/smoke-evidence.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import FailureEvidence, { readZip, traceConsole } from './failure-evidence-reporter.mjs';
import { smokeEvidence } from './smoke-evidence.mjs';

/** A zip as Playwright's writer lays one out: local headers with data descriptors, sizes in the central directory. */
function zip(entries: [string, string, 'stored' | 'deflate'][]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text, how] of entries) {
    const raw = Buffer.from(text);
    const data = how === 'stored' ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 6); // sizes follow in a data descriptor
    local.writeUInt16LE(how === 'stored' ? 0 : 8, 8);
    local.writeUInt16LE(nameBytes.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(data.length, 8);
    descriptor.writeUInt32LE(raw.length, 12);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(how === 'stored' ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data, descriptor);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length + 16;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const line = (event: object) => JSON.stringify(event);
const trace = zip([
  ['0-trace.trace', [
    line({ version: 8, type: 'context-options' }),
    line({ type: 'console', messageType: 'error', text: '页面错误', location: { url: 'http://h/app/x.js', lineNumber: 4 }, time: 1500, pageId: 'page@0123456789abcdef' }),
    line({ type: 'event', method: 'pageError', class: 'BrowserContext', time: 2000, pageId: 'page@0123456789abcdef',
      params: { error: { error: { message: 'boom', stack: 'Error: boom\n    at x' } } } }),
    'not json',
  ].join('\n'), 'deflate'],
  ['resources/abc.png', 'png bytes', 'stored'],
  ['1-trace.trace', line({ type: 'console', messageType: 'log', text: 'second context', time: 1000 }), 'stored'],
]);

test('readZip inflates stored and deflated entries and keeps only the names asked for', () => {
  const files = readZip(trace, (name: string) => name.endsWith('.trace'));
  assert.deepEqual([...files.keys()], ['0-trace.trace', '1-trace.trace']);
  assert.equal(files.get('1-trace.trace')!.toString(), line({ type: 'console', messageType: 'log', text: 'second context', time: 1000 }));
  assert.throws(() => readZip(Buffer.from('plain text, no zip')), /not a zip file/);
});

test('traceConsole lists console messages and page errors per context with time, page and location', () => {
  assert.deepEqual(traceConsole(trace), [
    '[+1.500s] [context 0 page 01234567] error: 页面错误 (http://h/app/x.js:5)',
    '[+2.000s] [context 0 page 01234567] pageerror: Error: boom\n    at x',
    '[+1.000s] [context 1] log: second context',
  ]);
});

test('the reporter writes console.log, the fixture slice and failure-index.json for a failed test only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'failure-evidence-'));
  try {
    const out = join(root, 'out');
    const dir = join(out, 'spec-a-desktop');
    const log = join(root, 'fixture.log');
    await writeFile(log, 'GET /before 200\n');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'trace.zip'), trace);
    const reporter = new FailureEvidence({ fixtureLogs: [log] });
    reporter.onBegin({ projects: [{ outputDir: out }], rootDir: root });
    const make = (id: string, title: string) => ({ id, expectedStatus: 'passed', titlePath: () => ['', 'desktop', 'a.spec.ts', title],
      location: { file: join(process.cwd(), 'test/a.spec.ts'), line: 3 }, parent: { project: () => ({ name: 'desktop' }) } });
    const passing = make('p', 'passes');
    reporter.onTestBegin(passing);
    reporter.onTestEnd(passing, { status: 'passed', retry: 0, attachments: [] });
    const failing = make('f', 'fails');
    reporter.onTestBegin(failing);
    await writeFile(log, 'GET /before 200\nGET /during 500\n');
    reporter.onTestEnd(failing, { status: 'failed', retry: 0, attachments: [{ name: 'trace', path: join(dir, 'trace.zip') }] });
    // A failure without attachments (before any page) still gets a directory of its own.
    const early = make('e', 'fails early');
    reporter.onTestBegin(early);
    reporter.onTestEnd(early, { status: 'timedOut', retry: 1, attachments: [] });
    const stderr = process.stderr.write;
    let printed = '';
    process.stderr.write = ((text: string) => { printed += text; return true; }) as typeof process.stderr.write;
    try { reporter.onEnd(); } finally { process.stderr.write = stderr; }
    assert.equal(await readFile(join(dir, 'fixture-server.log'), 'utf8'), 'GET /during 500\n');
    assert.match(await readFile(join(dir, 'console.log'), 'utf8'), /^\[\+1\.500s\] \[context 0 page 01234567\] error: 页面错误/);
    const index = JSON.parse(await readFile(join(out, 'failure-index.json'), 'utf8'));
    assert.deepEqual(index.map((row: { test: string; status: string; dir: string; files: string[] }) => [row.test, row.status, row.dir, row.files]), [
      ['desktop › a.spec.ts › fails', 'failed', dir, ['console.log', 'fixture-server.log', 'trace.zip']],
      ['desktop › a.spec.ts › fails early', 'timedOut', join(out, 'evidence', 'desktop-a-spec-ts-fails-early-desktop-1'), ['fixture-server.log']],
    ]);
    assert.match(printed, /Failure evidence \(2\): .*failure-index\.json/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('with parallel workers a failed test gets the slice of its own slot\'s fixture log (result.parallelIndex)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'failure-evidence-slots-'));
  const before = process.env.CLIENT_FIXTURE_LOGS;
  try {
    const out = join(root, 'out');
    const logs = [join(root, 'fixture-31866.log'), join(root, 'fixture-31886.log')];
    await writeFile(logs[0], 'GET /slot0-before 200\n');
    await writeFile(logs[1], 'GET /slot1-before 200\n');
    // playwright.config.ts hands the logs over in CLIENT_FIXTURE_LOGS, slot i at entry i (path.delimiter between).
    process.env.CLIENT_FIXTURE_LOGS = logs.join(delimiter);
    const reporter = new FailureEvidence();
    reporter.onBegin({ projects: [{ outputDir: out }], rootDir: root });
    const failing = { id: 's', expectedStatus: 'passed', titlePath: () => ['', 'desktop', 'b.spec.ts', 'fails on slot 1'],
      location: { file: join(process.cwd(), 'test/b.spec.ts'), line: 7 }, parent: { project: () => ({ name: 'desktop' }) } };
    reporter.onTestBegin(failing, { parallelIndex: 1, retry: 0 });
    await writeFile(logs[0], 'GET /slot0-before 200\nGET /slot0-other-worker 200\n');
    await writeFile(logs[1], 'GET /slot1-before 200\nGET /slot1-during 500\n');
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      reporter.onTestEnd(failing, { status: 'failed', retry: 0, parallelIndex: 1, attachments: [] });
      reporter.onEnd();
    } finally { process.stderr.write = stderr; }
    const dir = join(out, 'evidence', 'desktop-b-spec-ts-fails-on-slot-1-desktop-0');
    assert.equal(await readFile(join(dir, 'fixture-server.log'), 'utf8'), 'GET /slot1-during 500\n');
  } finally {
    if (before === undefined) delete process.env.CLIENT_FIXTURE_LOGS; else process.env.CLIENT_FIXTURE_LOGS = before;
    await rm(root, { recursive: true, force: true });
  }
});

test('smokeEvidence: nothing on success; on failure the error, the logs and every page screenshot in its directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'smoke-evidence-'));
  try {
    const evidence = smokeEvidence('demo', { root });
    assert.equal(evidence.dir, join(root, 'evidence', 'demo'));
    const page = {
      handlers: new Map<string, (value: unknown) => void>(),
      on(name: string, handler: (value: unknown) => void) { this.handlers.set(name, handler); },
      url: () => 'http://127.0.0.1:1/app/',
      isClosed: () => false,
      async screenshot({ path }: { path: string }) { await writeFile(path, 'png'); },
      async evaluate() { return { boot: 'fatal', fatal: 'asset-load', detail: { code: 'asset-load', message: '无法加载 x', at: 't' } }; },
    };
    evidence.watchPage(page, 'host');
    page.handlers.get('console')!({ type: () => 'error', text: () => '控制台错误' });
    page.handlers.get('pageerror')!(new Error('页面异常'));
    evidence.log('main: started');
    const dir = await evidence.fail(new Error('断言失败'), { pages: [page] });
    assert.equal(dir, evidence.dir);
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ['failure.txt', 'host-1.png', 'index.json', 'log.txt']);
    assert.match(await readFile(join(dir, 'failure.txt'), 'utf8'), /^Error: 断言失败/);
    const logText = await readFile(join(dir, 'log.txt'), 'utf8');
    assert.match(logText, /\[host\] console error: 控制台错误/);
    assert.match(logText, /\[host\] pageerror: Error: 页面异常/);
    assert.match(logText, /main: started/);
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.deepEqual(index.pages, [{ label: 'host-1', url: 'http://127.0.0.1:1/app/', screenshot: 'host-1.png',
      boot: { boot: 'fatal', fatal: 'asset-load', detail: { code: 'asset-load', message: '无法加载 x', at: 't' } } }]);
    // A new run starts from an empty directory.
    smokeEvidence('demo', { root });
    await assert.rejects(readdir(dir), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
