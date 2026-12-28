import { runCommand } from '../account/command-sign-in.ts';

const maxAnswerBytes = 1024 * 1024;

export async function quotaAnswer(binary: string | undefined, args: string[],
  { env, cwd, signal }: { env: NodeJS.ProcessEnv; cwd?: string; signal: AbortSignal }): Promise<string> {
  signal.throwIfAborted();
  if (!binary) throw new Error('The command is not installed.');
  const { code, stdout } = await runCommand(binary, args, { env, cwd, signal, maxBuffer: maxAnswerBytes }).result;
  if (code !== 0) throw new Error('The command failed.');
  return stdout;
}

export function windowReading(usedPercent: unknown, resetsAt: unknown): { usedPercent?: number; resetsAt?: string } {
  const reset = typeof resetsAt === 'string' ? new Date(resetsAt) : undefined;
  return { ...(typeof usedPercent === 'number' && Number.isFinite(usedPercent) && { usedPercent }),
    ...(reset && !Number.isNaN(reset.getTime()) && { resetsAt: reset.toISOString() }) };
}
