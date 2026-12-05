// Playwright reporter: the evidence of a failed test in one place (README「失败证据」). Next to Playwright's own trace.zip,
// test-failed-*.png, video.webm and error-context.md in the test's output directory it writes
//   console.log          every browser console message and page error of the test, from trace.zip (all its contexts)
//   fixture-server.log   the requests its fixture server got while the test ran (test/serve-fixture.mjs, CLIENT_FIXTURE_LOG)
// and, at the end of the run, <outputDir>/failure-index.json: one row per failed test with its directory and files.
// Each parallel slot has a fixture server of its own (playwright.config.ts): CLIENT_FIXTURE_LOGS lists their logs, slot i at
// entry i, path.delimiter between (a reporter option { fixtureLogs } wins). A test's slice is its slot's log
// (result.parallelIndex) from the test's start to its end: exact, one test at a time runs on a slot.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { inflateRawSync } from 'node:zlib';

/** The files of a zip whose names pass `keep`, inflated (stored and deflate only, as Playwright writes them). */
export function readZip(buffer, keep = () => true) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = new Map();
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (!keep(name)) continue;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, inflateRawSync(data));
    else throw new Error(`zip entry ${name}: unsupported method ${method}`);
  }
  return files;
}

const where = location => location?.url ? ` (${location.url}:${(location.lineNumber ?? location.line ?? 0) + 1})` : '';

/** The console messages and page errors of a Playwright trace.zip as text lines, in time order per context. */
export function traceConsole(zip) {
  const traces = readZip(zip, name => /^(\d+-)?trace\.trace$/.test(name));
  const rows = [];
  for (const [name, data] of [...traces].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))) {
    const context = name.match(/^(\d+)-/)?.[1] ?? '0';
    for (const line of data.toString('utf8').split('\n')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const page = event.pageId ? ` ${String(event.pageId).replace(/^page@/, 'page ').slice(0, 13)}` : '';
      const head = `[+${(event.time / 1000).toFixed(3)}s] [context ${context}${page}]`;
      if (event.type === 'console') rows.push(`${head} ${event.messageType}: ${event.text}${where(event.location)}`);
      else if (event.type === 'event' && event.method === 'pageError') {
        const error = event.params?.error?.error ?? event.params?.error ?? {};
        rows.push(`${head} pageerror: ${error.stack ?? error.message ?? JSON.stringify(error)}`);
      }
    }
  }
  return rows;
}

const size = file => { try { return statSync(file).size; } catch { return 0; } };
const slug = text => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80) || 'test';

export default class FailureEvidence {
  constructor({ fixtureLogs = process.env.CLIENT_FIXTURE_LOGS?.split(delimiter).filter(Boolean) ?? [] } = {}) {
    this.fixtureLogs = fixtureLogs;
    this.starts = new Map();
    this.failures = [];
  }

  onBegin(config) {
    this.outputDir = config.projects[0]?.outputDir ?? join(config.rootDir, 'test-results');
  }

  /** The fixture log of the slot a test runs on (a result without parallelIndex: slot 0). */
  fixtureLog(result) {
    return this.fixtureLogs[result?.parallelIndex ?? 0];
  }

  onTestBegin(test, result) {
    const log = this.fixtureLog(result);
    if (log) this.starts.set(test.id, size(log));
  }

  onTestEnd(test, result) {
    if (result.status === test.expectedStatus || result.status === 'skipped') return;
    const project = test.parent.project()?.name ?? '';
    const attached = result.attachments.filter(attachment => attachment.path);
    const dir = attached.length ? dirname(attached[0].path)
      : join(this.outputDir, 'evidence', `${slug(test.titlePath().slice(1).join(' '))}-${project}-${result.retry}`);
    mkdirSync(dir, { recursive: true });
    const notes = [];
    const trace = attached.find(attachment => attachment.name === 'trace');
    if (trace && existsSync(trace.path)) {
      try {
        const lines = traceConsole(readFileSync(trace.path));
        writeFileSync(join(dir, 'console.log'), lines.length ? `${lines.join('\n')}\n` : '(no console messages or page errors)\n');
      } catch (error) { notes.push(`console.log: ${error.message}`); }
    }
    const fixtureLog = this.fixtureLog(result);
    if (fixtureLog && existsSync(fixtureLog)) {
      const log = readFileSync(fixtureLog);
      writeFileSync(join(dir, 'fixture-server.log'), log.subarray(Math.min(this.starts.get(test.id) ?? 0, log.length)));
    }
    if (notes.length) writeFileSync(join(dir, 'evidence-notes.txt'), `${notes.join('\n')}\n`);
    this.failures.push({ test: test.titlePath().slice(1).join(' › '), file: relative(process.cwd(), test.location.file),
      line: test.location.line, project, status: result.status, retry: result.retry, dir, files: readdirSync(dir).sort() });
  }

  onEnd() {
    if (!this.failures.length || !this.outputDir) return;
    mkdirSync(this.outputDir, { recursive: true });
    const index = join(this.outputDir, 'failure-index.json');
    writeFileSync(index, `${JSON.stringify(this.failures, null, 2)}\n`);
    process.stderr.write(`\nFailure evidence (${this.failures.length}): ${index}\n` +
      '  each dir: trace.zip (npx playwright show-trace <dir>/trace.zip), test-failed-*.png, video.webm, console.log, fixture-server.log\n');
  }

  printsToStdio() { return false; }
}
