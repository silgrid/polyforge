// The scripted model of post_office_test.go behind fixtures/butler/fake-pi.mjs. It writes down each turn's input and,
// like a model at work, runs pf in the session's own shell where its input asks for it.
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const note = (name, row) => appendFileSync(join(process.env.FAKE_BUTLER_CONTROL, name), JSON.stringify(row) + '\n');
export function guard() {}

/**
 * The pf commands an input asks for, as arguments: its `RUN [...]` lines, when it is the test's own order or a letter
 * ({id}: that letter), else what the composer's 「@」 block says to use, with the owner's words before it as the text.
 */
function commands(text) {
  const letter = /\[local message id=(\S+) /.exec(text)?.[1];
  if (letter || text.startsWith('RUN ')) {
    return [...text.matchAll(/^RUN (.+)$/gm)].map(([, args]) => JSON.parse(args).map(arg => arg === '{id}' ? letter : arg));
  }
  const words = text.split('\n\n')[0];
  return [...text.matchAll(/：用 `pf (.+?)` 联系/g)].map(([, command]) => [...command.split(' ').slice(0, -1), words]);
}

export const createBrain = ({ sessionId: session }) => ({
  stop() {}, tokens: () => 0,
  prompt(text) {
    note('inputs.jsonl', { session, text });
    for (const args of commands(text)) {
      const { status: code, stdout: out, stderr: err } = spawnSync('pf', args, { encoding: 'utf8' });
      note('ran.jsonl', { session, args, code, out, err });
    }
    return '好';
  },
});
