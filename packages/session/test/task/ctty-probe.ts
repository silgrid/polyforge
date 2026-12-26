// The station-on-a-terminal half of TestTaskAgentHasNoControllingTerminal (Go agent_ctty_linux_test.go's helper):
// dispatch.test.ts runs this under `script` (a pty as its controlling terminal); it runs one task agent the way the
// station does — a fake pi that reports its own tty number as its text — and prints both tty numbers.
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCandidate } from '../../src/harness/index.ts';
import { TokenRegistry } from '@polyforge/identity';
import { ExecRunner } from '../../src/task/index.ts';

const dir = await mkdtemp(join(tmpdir(), 'E8-ctty-'));
try {
  const bin = join(dir, 'pi');
  await writeFile(bin, `#!/bin/sh
cat >/dev/null
n=$(cut -d' ' -f7 /proc/$$/stat)
echo '{"type":"message_update","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"'"$n"'"}]}}'
`);
  await chmod(bin, 0o755);
  const r = new ExecRunner({
    piBin: bin, claudeConfigDir: '', state: '/nonexistent-test-state', piAgentDir: '', daemonID: 'd', socketPath: '', hub: 'default', tokens: new TokenRegistry(),
  });
  const { result, err } = await r.run(new AbortController().signal, {
    candidate: parseCandidate('pi:m'), prompt: 'hi', maxTokens: 1000, workDir: dir, taskID: 'task_0123456789abcdef',
    workItem: '', attempt: 1, scratchTaskDir: '', scratchRawDir: '', limits: {},
  });
  if (err) throw err;
  const stat = await readFile('/proc/self/stat', 'utf8');
  const self = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[4];
  process.stdout.write(`station=${self} agent=${result.report}\n`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
