// playwright-reporter.mjs: writes each finished test, and the moment the first one starts, to REPEAT_TESTS_EVENTS as it
// happens: repeat.mjs counts the runs of a Playwright it stops at the deadline, and leaves the page's build out of the time.
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';

const write = event => appendFileSync(process.env.REPEAT_TESTS_EVENTS, `${JSON.stringify(event)}\n`);

export default class {
  #started = false;
  onTestBegin() {
    if (!this.#started) write({ start: Date.now() });
    this.#started = true;
  }
  onTestEnd(test, result) {
    if (result.status === 'interrupted') return;
    write({ name: `${relative(process.cwd(), test.location.file)}:${test.location.line} ${test.title} [${test.parent.project().name}]`, ok: test.ok(), at: Date.now() });
  }
}
