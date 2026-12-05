import { randomUUID } from 'node:crypto';
import { realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, record } from './http.ts';
import { openRecordFile, piWorkDir, readPiRecord } from './pi-background.ts';
import { procStartTime } from './pi-extensions/common.ts';

// A steer typed in the page for a running Pi sub-agent (pi-extensions/PROTOCOL.md §7): the request goes into the
// agent's inbox under the extensions' data root and the extension in the session's Pi answers it once Pi queued the
// steer. Pi delivers it after the sub-agent's current step, before its next model call; nothing is interrupted.
// The parent model is not told now: the extension lists page steers in the agent's completion notification.

/** The longest steer, in UTF-8 bytes (the extension's STEER_MAX_BYTES). */
export const steerMaxBytes = 8 * 1024;
/** How long the route waits for the extension's answer. */
export const steerAnswerMs = 5_000;
const pollMs = 50;
const answerLimit = 16 * 1024;

const refused = (status: number, message: string) => new HttpError(status, message, { ok: false, outcome: 'refused' });
const ended = () => refused(409, '子 Agent 已经结束，插话未送达。');

/** The steer text of a request body `{message}`: trimmed, 1…8 KiB of UTF-8. */
export function steerMessage(input: Record<string, unknown>): string {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (Object.keys(input).length !== 1 || !message || Buffer.byteLength(message) > steerMaxBytes) {
    throw new HttpError(400, `插话内容需为 1–${steerMaxBytes} 字节的文字。`, { ok: false, outcome: 'refused' });
  }
  return message;
}

async function readAnswer(path: string): Promise<Record<string, unknown> | undefined> {
  const file = await openRecordFile(path);
  if (!file) return;
  try {
    if (file.size > answerLimit) return {};
    return record(JSON.parse((await file.handle.readFile()).toString('utf8'))) ?? {};
  } catch { return {}; } finally { await file.handle.close(); }
}

/**
 * Hands `message` to the running sub-agent `agentId` of Pi session `sessionId` and waits (at most `waitMs`) for the
 * extension to queue it. Refusals (`outcome: 'refused'`) mean the steer was not delivered: the agent ended, is run by
 * another process, or did not take the request in time (withdrawn). A 504 means the extension took it but did not
 * answer: the outcome is unknown.
 */
export async function steerPiSubagent(sessionId: string, agentId: string, message: string, waitMs = steerAnswerMs):
  Promise<{ disposition: 'queued' }> {
  const dir = await piWorkDir('subagents', sessionId, agentId);
  const data = await readPiRecord(join(dir, 'agent.json'));
  if (data?.agentId !== agentId || data.sessionId !== sessionId || data.status !== 'running') throw ended();
  const pid = data.childPid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof data.childStart !== 'number' ||
      procStartTime(pid) !== data.childStart) throw ended();
  const inbox = join(dir, 'inbox');
  try {
    if (await realpath(inbox) !== inbox) throw new Error('moved');
  } catch {
    throw refused(409, '这个子 Agent 不接受插话。');
  }
  const id = randomUUID();
  const request = join(inbox, `${id}.req.json`);
  const temporary = join(inbox, `${id}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify({ message }), { flag: 'wx', mode: 0o600 });
    await rename(temporary, request);
  } catch {
    await unlink(temporary).catch(() => {});
    throw refused(409, '无法写入插话请求，插话未送达。');
  }
  const answerPath = join(inbox, `${id}.ack.json`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const answer = await readAnswer(answerPath);
    if (answer) {
      await unlink(answerPath).catch(() => {});
      if (answer.disposition === 'queued') return { disposition: 'queued' };
      if (answer.error === 'invalid') throw refused(400, `插话内容不被接受：${String(answer.message ?? '').slice(0, 200)}`);
      if (answer.error === 'not-steerable') throw refused(409, '这个子 Agent 由另一个 Pi 进程运行，无法从这里插话。');
      throw ended();
    }
    if (Date.now() >= deadline) break;
    await delay(pollMs);
  }
  // Still there: the extension never took it, so withdrawing it means it was not delivered.
  try {
    await unlink(request);
  } catch {
    // Taken: its answer may have come just now.
    const late = await readAnswer(answerPath);
    if (late?.disposition === 'queued') {
      await unlink(answerPath).catch(() => {});
      return { disposition: 'queued' };
    }
    throw new HttpError(504, '子 Agent 已收到插话但未确认，结果未知，请查看子会话记录。');
  }
  throw refused(409, '子 Agent 没有响应，插话未送达。');
}
