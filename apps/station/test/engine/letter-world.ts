import type { TestContext } from 'node:test';
import { agentWorld, type Live } from './agent-world.ts';

const idOf = (prompt: string) => /^\[local message id=(\S+)/.exec(prompt)![1]!;
/** Each harness names its shell its own way; Antigravity gives a title and a kind. */
const shell = (harness: string) => harness === 'antigravity' ? { toolName: 'npm test', kind: 'execute' } : { toolName: harness === 'pi' ? 'bash' : 'Bash' };

export async function letterWorld(t: TestContext, options?: Parameters<typeof agentWorld>[1]) {
  const world = await agentWorld(t, options);
  const { pf, ask, latest, eventually, live } = world;
  return { ...world,
    get services() { return world.services; },
    /** Writes a letter that opens a turn at once, and gives its id. */
    async write(from: string, to: string, text: string) {
      const before = live.filter(session => session.id === to).flatMap(({ prompts }) => prompts).length;
      await ask(from, to, text);
      await eventually(() => { if (live.filter(session => session.id === to).flatMap(({ prompts }) => prompts).length === before) throw new Error('not delivered yet'); });
      return idOf(latest(to).prompts.at(-1)!);
    },
    async standing(from: string, id: string) {
      const { stdout, stderr } = await pf(from, ['--json', 'msg', 'status', id]);
      if (!stdout) throw new Error(stderr);
      const { state, progress, answer } = JSON.parse(stdout);
      return { state, progress, answer };
    },
    runs(session: Live, id: string) { session.raw({ type: 'tool_execution_start', toolCallId: id, args: { command: 'npm test' }, ...shell(session.harness) }); },
    ran(session: Live, id: string) { session.raw({ type: 'tool_execution_end', toolCallId: id, result: { content: [] }, isError: false, ...shell(session.harness) }); },
    notices: (id: string) => world.services.mailbox.lettersIn(`session:${id}`).filter(row => row.id.startsWith('stopped:')).map(({ text }) => text),
  };
}
