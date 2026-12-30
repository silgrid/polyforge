import { randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { object as record } from '@polyforge/contract';
import { failure, writeFileAtomic } from '@polyforge/kernel';
import { refused } from './errors.ts';
import { openRecordFile, piWorkDir, readPiRecord } from './pi-background.ts';
import { procStartTime } from './pi-extensions/common.ts';

export const steerMaxBytes = 8 * 1024;
export const steerAnswerMs = 5_000;
const pollMs = 50;
const answerLimit = 16 * 1024;

const ended = () => refused(409, '子 agent 已经结束，插话未送达。');

export function steerMessage(input: Record<string, unknown>): string {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (Object.keys(input).length !== 1 || !message || Buffer.byteLength(message) > steerMaxBytes) {
    throw failure(400, `插话内容需为 1–${steerMaxBytes} 字节的文字。`, { ok: false, outcome: 'refused' });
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
    throw refused(409, '这个子 agent 不接受插话。');
  }
  const id = randomUUID();
  const request = join(inbox, `${id}.req.json`);
  try {
    writeFileAtomic(request, JSON.stringify({ message }), { tempName: `${id}.tmp` });
  } catch {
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
      if (answer.error === 'not-steerable') throw refused(409, '这个子 agent 由另一个 Pi 进程运行，无法从这里插话。');
      throw ended();
    }
    if (Date.now() >= deadline) break;
    await delay(pollMs);
  }
  try {
    await unlink(request);
  } catch {
    const late = await readAnswer(answerPath);
    if (late?.disposition === 'queued') {
      await unlink(answerPath).catch(() => {});
      return { disposition: 'queued' };
    }
    throw failure(504, '子 agent 已收到插话但未确认，结果未知，请查看子会话记录。');
  }
  throw refused(409, '子 agent 没有响应，插话未送达。');
}
