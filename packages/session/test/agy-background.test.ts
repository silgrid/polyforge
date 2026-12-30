// carries: packages/session/src/agy-background.ts packages/session/src/pi-background.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { later } from '../../../test/fixtures/teardown.ts';
import { agyBackgroundTranscript } from '../src/agy-background.ts';

type Recorded = { id: string; rows: object[]; letters: { id: string; content: string }[] };
const recorded = JSON.parse(readFileSync(new URL('./fixtures/agy-subagents.json', import.meta.url), 'utf8')) as Record<string, Recorded>;

test('what a sub-agent of agy was told, said and ran is read from what agy wrote down', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pf-agy-record-')), home = process.env.HOME;
  later(t, () => { process.env.HOME = home; rmSync(root, { recursive: true, force: true }); });
  process.env.HOME = root;
  const read = async (name: string) => {
    const { id, rows, letters } = recorded[name]!, dir = join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated');
    for (const part of ['logs', 'messages']) mkdirSync(join(dir, part), { recursive: true });
    writeFileSync(join(dir, 'logs', 'transcript.jsonl'), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
    for (const letter of letters) writeFileSync(join(dir, 'messages', `${letter.id}.json`), JSON.stringify(letter));
    const { agentId, context } = await agyBackgroundTranscript(id);
    assert.deepEqual([agentId, context.hasMore], [id, false]);
    return (context.messages as any[]).map(row => row.type === 'tool' ? [row.toolName, row.ended === true ? !row.isError : undefined] : `${row.role}: ${row.content[0].text}`);
  };
  assert.deepEqual(await read('refused'), [
    'user: Run the shell command `ls /nope-915; exit 3`, then run the shell command `echo denyme` (it may be refused; do not retry), then view the file `/work/missing-915.txt` with your file viewing tool (`read_file`), then report back to the parent agent with the results.',
    ['ls /nope-915; exit 3', false], ['echo denyme', false], 'user: Run `cat a.txt` and report the output.', ['read_file', false], ['cat a.txt', true], ['send_message', true],
    'assistant: Reported all results to the parent agent.']);
  assert.deepEqual(await read('background'), ['user: Run the shell command `sleep 12; echo a-done` and report back the output when done.',
    ['sleep 12; echo a-done', true], 'assistant: Waiting for the background command to finish.', ['send_message', true], 'assistant: Reported command output to caller.']);
  assert.deepEqual((await read('background-stopped')).slice(1), [['sleep 25; echo a-done', false]]);
  assert.deepEqual((await read('stopped')).slice(1), [['sleep 20; echo slept', false]]);
  assert.deepEqual((await read('parent')).slice(1), [['invoke_subagent', true], ['seq 1 4000', true], 'assistant: Waiting for Worker to report back.', ['send_message', true], 'assistant: Reported results back to parent.']);
  assert.deepEqual((await read('woken')).slice(1), [['sleep 60; echo survived', false], 'user: Please run `echo back-again` now and report the output back to me.', ['echo back-again', true], ['send_message', true], 'assistant: Done.']);

  const { rows, letters } = recorded.background!, said = letters.find(({ content }) => content.startsWith('Task id'))!;
  for (const [name, content, ok] of [['quotes a failure', said.content.replace('a-done', 'The task was canceled.\r\nCommand exited with code 1.'), true], ['failed', said.content.replace('code 0', 'code 3'), false]] as const) {
    recorded[name] = { id: recorded.background!.id, rows, letters: [{ ...said, content }] };
    assert.deepEqual((await read(name))[1], ['sleep 12; echo a-done', ok], name);
  }
  recorded.running = { id: 'eeeeeeee-0000-4000-8000-000000000000', rows: recorded.background!.rows.slice(0, 4), letters: [] };
  assert.deepEqual((await read('running')).slice(1), [['sleep 12; echo a-done', undefined], 'assistant: Waiting for the background command to finish.']);
  assert.deepEqual((await agyBackgroundTranscript('dddddddd-0000-4000-8000-000000000000')).context, { messages: [], hasMore: false });
});
