import { codexAnswer, codexApproval, codexCommandAsk, codexDecision, codexFileAsk, codexMcpAsk } from '../access/index.ts';
import { attachCodex, codexHandshake } from '../codex-rpc.ts';
import { TaskStderrBytes, type HarnessProcess, type Stdio } from '../frame/index.ts';

export type CodexOnce = { prompt: string; model: string; effort: string; cwd: string };

const asks = [codexCommandAsk, codexFileAsk, codexMcpAsk];

export function attachCodexOnce(child: HarnessProcess, { prompt, model, effort, cwd }: CodexOnce, onLine: (line: string) => void): Stdio {
  let thread: string | undefined;
  const rpc = attachCodex(child, {
    onLine,
    onRequest: (method, params) => asks.includes(method)
      ? Promise.resolve(codexAnswer(method, codexDecision({ method, params }, undefined, 'task') === 'allow' ? 'allow' : 'deny')) : undefined,
    onNotify(method, params) { if (method === 'turn/completed' && params.threadId === thread) rpc.closeInput(); },
  }, { stderrKeep: 'head', stderrBytes: TaskStderrBytes });
  async function run() {
    await codexHandshake(rpc);
    ({ thread: { id: thread } } = await rpc.call<{ thread: { id: string } }>('thread/start',
      { cwd, model, ephemeral: true, sandbox: 'danger-full-access', ...codexApproval('task') }));
    await rpc.call('turn/start', { threadId: thread, input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...(effort && { effort }), approvalsReviewer: 'user' });
  }
  // What Codex refused is in the lines already; closing its input ends the process.
  run().catch(() => rpc.closeInput());
  return rpc;
}
