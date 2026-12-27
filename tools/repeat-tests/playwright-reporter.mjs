// playwright-reporter.mjs: writes the tests to run, each finished one, and the moment the first one starts, to
// REPEAT_TESTS_EVENTS as it happens: repeat.mjs counts the runs of a Playwright it stops at the deadline, names those that
// finished none, and leaves the page's build out of the time.
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';

const write = event => appendFileSync(process.env.REPEAT_TESTS_EVENTS, `${JSON.stringify(event)}\n`);
const name = test => `${relative(process.cwd(), test.location.file)}:${test.location.line} ${test.title} [${test.parent.project().name}]`;

export default class {
  #started = false;
  onBegin(config, suite) {
    write({ planned: [...new Set(suite.allTests().map(name))] });
  }
  onTestBegin() {
    if (!this.#started) write({ start: Date.now() });
    this.#started = true;
  }
  onTestEnd(test, result) {
    if (result.status === 'interrupted') return;
    write({ name: name(test), ok: test.ok(), at: Date.now() });
  }
}
