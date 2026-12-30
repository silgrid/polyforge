import { posix } from 'node:path';
import { expandActions, matchCommand } from './actions.ts';
import type { Access, Action, StepAccess } from './types.ts';

export type ToolAsk = { kind: 'read' | 'write' | 'execute' | 'web' | 'unknown'; paths?: string[]; command?: string; readOnly?: boolean };
export type PermitContext = { access: Access; step?: StepAccess; unattended: boolean; cwd: string };
export type PermitDecision = 'allow' | 'deny' | 'confirm';

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function insideWorkspace(cwd: string, target: string): boolean {
  if (target === '') return false;
  return within(posix.resolve(cwd), posix.resolve(cwd, target));
}

function hit(command: string, actions: readonly Action[]) {
  if (command === '' || actions.length === 0) return undefined;
  return matchCommand(command, expandActions(actions))[0];
}

export const stepAccess = ({ files = 'any', network = 'off', deny = [] }: StepAccess = {}): Access => ({ autonomy: 'full', files, network, confirm: [], deny });

/** For a harness that asks the host before it acts: what the session's or the step's permission says. */
export function permit(tool: ToolAsk, ctx: PermitContext): PermitDecision {
  const ask = (): PermitDecision => ctx.unattended ? 'deny' : 'confirm';
  const access = ctx.step ? stepAccess(ctx.step) : ctx.access;
  const write = (target: string): boolean => {
    if (access.files === 'any') return true;
    if (!insideWorkspace(ctx.cwd, target)) return false;
    if (access.files === 'workspace') return true;
    return ctx.step !== undefined && !within(posix.resolve(ctx.cwd, 'repos'), posix.resolve(ctx.cwd, target));
  };
  switch (tool.kind) {
    case 'web': return access.network === 'open' ? 'allow' : 'deny';
    case 'read': return 'allow';
    case 'write':
      if (!(tool.paths?.length ? tool.paths : ['']).every(write)) return 'deny';
      return access.autonomy === 'ask' ? ask() : 'allow';
    case 'execute': {
      const command = tool.command ?? '';
      if (command === '') return ask();
      if (hit(command, access.deny)) return 'deny';
      if (hit(command, access.confirm)) return ask();
      return access.autonomy === 'full' || tool.readOnly ? 'allow' : ask();
    }
    case 'unknown': return ask();
  }
}
