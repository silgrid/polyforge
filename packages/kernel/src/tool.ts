import { execFile } from 'node:child_process';
import { errorText } from './errors/index.ts';

/** A step's failure: `message` is the page's one line, `detail` what 「复制详情」 copies, `reason` a route's fixed code. */
export class StepFailure extends Error {
  // Plain fields: the station runs with Node's type stripping, which has no parameter properties.
  readonly reason: string;
  readonly detail?: string;
  constructor(reason: string, message: string, detail?: string) {
    super(message);
    this.reason = reason;
    this.detail = detail;
  }
}

export const messageOf = (error: unknown) => errorText(error).split('\n')[0].slice(0, 300);

/** A response body whole, or undefined (the body cancelled) once it exceeds `limit` bytes; rejects as the stream does. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body?.getReader();
  for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader!.read()) {
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader!.cancel();
      return;
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks, size);
}

/** A short command's end: its exit (null when it did not exit), its output, and whether its time limit killed it. */
export type Ran = { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string };

/** Runs `file` (no shell, cwd `/`), killed with SIGKILL after `timeoutMs`; never rejects. */
export function runFile(file: string, args: string[], { timeoutMs, signal, env, maxBuffer = 64 * 1024 }:
  { timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv; maxBuffer?: number }): Promise<Ran> {
  return new Promise(resolve => {
    execFile(file, args, { env, cwd: '/', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer, signal }, (error, stdout, stderr) => {
      const failed = error as (NodeJS.ErrnoException & { code?: number | string | null; killed?: boolean }) | null;
      resolve({ code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0, stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''), timedOut: Boolean(failed?.killed && failed.name !== 'AbortError'),
        ...(failed ? { error: messageOf(failed) } : {}) });
    });
  });
}
