import { failure as refused } from '@polyforge/kernel';
import { backgroundId } from '@polyforge/contract';
import type { Session, SessionStore } from '../store.ts';
import { agyBackgroundTranscript } from '../agy-background.ts';
import { claudeBackgroundTranscript } from '../claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, stopPiBackground } from '../pi-background.ts';
import { steerMessage, steerPiSubagent } from '../pi-steer.ts';
import { piSubagentWorktree, removePiSubagentWorktree } from '../pi-worktree.ts';
import { requireWorkflowHostSession, type Principal, type Turns } from './turns.ts';

type BackgroundDeps = Pick<Turns, 'hostFor' | 'hostOf'> & {
  store: SessionStore;
  worktreeRoots(): string | readonly string[];
};

export function createBackground({ store, hostFor, hostOf, worktreeRoots }: BackgroundDeps) {
  async function background(_principal: Principal, call: {
    session: Session; task: string; part: string; method: string; tail?: string; maxBytes?: string; before?: string;
    body?: () => Promise<unknown>; verify(): void;
  }) {
    const { session, task: taskId, part, method, verify, body } = call;
    const { id } = session;
    requireWorkflowHostSession(_principal, session);
    if (
      (session.harness === 'claude' && (part === 'transcript' || part === 'detach'))
      || (session.harness === 'antigravity' && part === 'transcript')
      || ((session.harness === 'claude' || session.harness === 'codex') && (part === 'output' || part === 'stop'))
    ) {
      if (part === 'detach') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个子 agent。');
        await hostFor(session).detachAgent(taskId);
        return { ok: true };
      }
      if (part === 'stop') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
        await hostFor(session).stopBackground(taskId);
        return { ok: true };
      }
      if (method !== 'GET') throw refused(405, 'Method not allowed.');
      const tail = call.tail;
      if (tail !== undefined && (!/^\d{1,4}$/.test(tail) || Number(tail) > piTranscriptRows)) throw refused(400, 'Invalid tail.');
      verify();
      if (part === 'output' && !backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
      if (session.harness === 'antigravity') {
        if (!store.agentTool(id, taskId)) throw refused(404, '找不到这个子 agent 的记录。');
        return agyBackgroundTranscript(taskId, Number(tail) || undefined);
      }
      return part === 'output' ? await (hostOf(id) ?? hostFor(session)).backgroundOutput(taskId)
        : await claudeBackgroundTranscript(id, taskId, Number(tail) || undefined);
    }
    if (session.harness !== 'pi' || part === 'detach') throw refused(404, 'Session not found.');
    if (part === 'worktree') {
      if (method !== 'GET' && method !== 'POST') throw refused(405, 'Method not allowed.');
      if (method === 'GET') {
        const view = await piSubagentWorktree(id, taskId, worktreeRoots());
        verify();
        return view;
      }
      verify();
      const input = await body?.() as Record<string, unknown> | undefined;
      if (input?.action !== 'remove' || Object.keys(input ?? {}).length !== 1) {
        throw refused(400, 'Expected {"action": "remove"}.', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await removePiSubagentWorktree(id, taskId, worktreeRoots()) };
    }
    if (part === 'steer') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const message = steerMessage(await body?.() as Record<string, unknown>);
      const task = hostOf(id)?.runningBackground(taskId);
      if (task?.kind !== 'agent' || task.steerable !== true) {
        throw refused(409, '子 agent 已经结束或不接受插话。', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await steerPiSubagent(id, taskId, message) };
    }
    if (part === 'stop') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const task = hostOf(id)?.runningBackground(taskId);
      if (task?.kind !== 'bash' && task?.kind !== 'agent') {
        throw refused(409, '任务已经结束，无需停止。', { ok: false, outcome: 'refused' });
      }
      await stopPiBackground(id, taskId, task.kind);
      return { ok: true };
    }
    if (method !== 'GET') throw refused(405, 'Method not allowed.');
    const count = (name: 'maxBytes' | 'before' | 'tail', max: number) => {
      const value = call[name];
      const number = value === undefined ? undefined : Number(value);
      if (number !== undefined && (!/^\d{1,12}$/.test(value!) || number > max)) throw refused(400, `Invalid ${name}.`);
      return number;
    };
    const result = part === 'output'
      ? await piBackgroundOutput(id, taskId, count('maxBytes', piOutputLimit) || piOutputLimit, count('before', Number.MAX_SAFE_INTEGER))
      : await piBackgroundTranscript(id, taskId, count('tail', piTranscriptRows) || piTranscriptRows);
    verify();
    return result;
  }

  return background;
}
