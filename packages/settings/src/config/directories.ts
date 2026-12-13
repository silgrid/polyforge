import { randomInt } from 'node:crypto';
import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileError, pathBytes } from '@polyforge/kernel';

export function validateWorkspaceRoot(ws: string): void {
  let st;
  try {
    st = statSync(pathBytes(ws));
  } catch (err) {
    throw new Error(`workspace ${ws}: ${fileError('stat', ws, err).message}`);
  }
  if (!st.isDirectory()) throw new Error(`workspace ${ws} is not a directory`);
  const capsules = join(ws, 'capsules');
  try {
    mkdirSync(pathBytes(capsules), { recursive: true, mode: 0o755 });
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ cannot be created: ${(err as Error).message}`);
  }
  const name = join(capsules, `.write-probe-${randomInt(0, 2 ** 32)}`);
  let fd: number;
  try {
    fd = openSync(pathBytes(name), 'wx', 0o600);
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ is not writable: ${fileError('open', name, err).message}`);
  }
  closeSync(fd);
  try {
    rmSync(pathBytes(name));
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ write probe residue: ${fileError('remove', name, err).message}`);
  }
}

export function validateOperatorAgentDir(dir: string): void {
  const auth = join(dir, 'auth.json');
  try {
    statSync(pathBytes(auth));
  } catch (err) {
    throw new Error(`operator_agent_dir ${dir}: ${auth} is not readable: ${fileError('stat', auth, err).message}`);
  }
}
