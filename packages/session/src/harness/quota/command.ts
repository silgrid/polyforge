// A harness whose quota is a command's answer: its run, and the readings its parsers share.
import { runCommand } from '../account/command-sign-in.ts';

const maxAnswerBytes = 1024 * 1024;

/** The command's stdout; a throw when it is not there, fails or is stopped. What it printed never leaves the parser. */
export async function quotaAnswer(binary: string | undefined, args: string[],
  { env, cwd, signal }: { env: NodeJS.ProcessEnv; cwd?: string; signal: AbortSignal }): Promise<string> {
  signal.throwIfAborted();
  if (!binary) throw new Error('The command is not installed.');
  const { code, stdout } = await runCommand(binary, args, { env, cwd, signal, maxBuffer: maxAnswerBytes }).result;
  if (code !== 0) throw new Error('The command failed.');
  return stdout;
}

/** What a harness did not say, or said in another shape, is absent: never 0, never a date that is none. */
export function windowReading(usedPercent: unknown, resetsAt: unknown): { usedPercent?: number; resetsAt?: string } {
  const reset = typeof resetsAt === 'string' ? new Date(resetsAt) : undefined;
  return { ...(typeof usedPercent === 'number' && Number.isFinite(usedPercent) && { usedPercent }),
    ...(reset && !Number.isNaN(reset.getTime()) && { resetsAt: reset.toISOString() }) };
}
