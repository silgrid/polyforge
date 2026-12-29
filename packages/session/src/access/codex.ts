import type { CodexItem } from '../codex-rpc.ts';
import { commandSegments } from './actions.ts';
import { permit, type PermitContext, type PermitDecision } from './permit.ts';

export type CodexGuard = PermitContext | 'task';

export const codexCommandAsk = 'item/commandExecution/requestApproval';
export const codexFileAsk = 'item/fileChange/requestApproval';
export const codexMcpAsk = 'mcpServer/elicitation/request';
export const codexAsks = [codexCommandAsk, codexFileAsk, codexMcpAsk];

type CommandAsk = { command?: string | null; commandActions?: { type: string }[] | null };
type McpAsk = { _meta?: { codex_approval_kind?: string } | null };

function unrestricted(guard: CodexGuard): boolean {
  if (guard === 'task') return false;
  const { step, access } = guard;
  return step ? (step.files ?? 'any') === 'any' && !step.deny?.length
    : access.autonomy === 'full' && access.files === 'any' && !access.confirm.length && !access.deny.length;
}

/** `untrusted` makes Codex ask before every command, file change and MCP tool; `on-request` only before an MCP tool. */
export function codexApproval(guard: CodexGuard): { approvalPolicy: 'on-request' | 'untrusted'; approvalsReviewer: 'user' } {
  return { approvalPolicy: unrestricted(guard) ? 'on-request' : 'untrusted', approvalsReviewer: 'user' };
}

/** The command the model wrote: Codex shows it quoted inside `/bin/bash -lc`. */
export function codexCommand(shown: string): string {
  const quoted = /^\S+ -l?c (.*)$/s.exec(shown)?.[1];
  return quoted?.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/gs,
    (_, single?: string, double?: string, bare?: string) => single ?? double?.replace(/\\(.)/gs, '$1') ?? bare!) ?? shown;
}

const views = /^(?:cd|ls|cat|head|tail|wc|cut|tr|nl|sort|grep|rg|find|sed -n [\d,$]+p)(?: |$)/;
const changes = /^(?:find .*-(?:delete|exec|ok|fprint|fls)|sort .*-(?:[A-Za-z]*o|-o)|rg .*--(?:pre|hostname-bin))/s;

/** Codex's own classes leave out what a pipe goes on to: `ls | xargs rm` is a list, `cat a | tee b` a read. */
function readOnly(command: string, actions: CommandAsk['commandActions']): boolean {
  return !!actions?.length && actions.every(({ type }) => type !== 'unknown')
    && commandSegments(command).every(segment => views.test(segment) && !changes.test(segment));
}

/** An elicitation that is no tool approval is a server's own form, which no page shows. */
export function codexDecision(request: { method: string; params: unknown }, item: CodexItem | undefined, guard: CodexGuard): PermitDecision {
  if (request.method === codexMcpAsk && (request.params as McpAsk)._meta?.codex_approval_kind !== 'mcp_tool_call') return 'deny';
  if (unrestricted(guard)) return 'allow';
  switch (request.method) {
    case codexCommandAsk: {
      if (guard === 'task') return 'allow';
      const { command, commandActions } = request.params as CommandAsk;
      const written = codexCommand(command ?? '');
      return permit({ kind: 'execute', command: written, readOnly: readOnly(written, commandActions) }, guard);
    }
    case codexFileAsk:
      if (guard === 'task') return 'deny';
      return permit({ kind: 'write', paths: item?.changes?.flatMap(({ path, kind }) => kind.move_path ? [path, kind.move_path] : [path]) }, guard);
    case codexMcpAsk:
      if (guard === 'task') return 'deny';
      if (guard.step || guard.access.autonomy === 'full') return 'allow';
      return permit({ kind: 'unknown' }, guard);
    default: return 'deny';
  }
}

export function codexAnswer(method: string, choice: 'allow' | 'deny' | 'session'): unknown {
  if (method === codexMcpAsk) {
    return choice === 'deny' ? { action: 'decline', content: null, _meta: null } : { action: 'accept', content: {}, _meta: null };
  }
  return { decision: { allow: 'accept', deny: 'decline', session: 'acceptForSession' }[choice] };
}
