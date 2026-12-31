import { failure as refused } from '@polyforge/kernel';
import type { WorkflowSessionView } from '@polyforge/contract';
import { authorizedCwd } from '@polyforge/settings/host';
import { agyNetworkRefusal } from '../access/antigravity.ts';
import type { Access } from '../access/index.ts';
import { isHarness, validWorkflowKey, type Harness, type Session, type SessionStore } from '../store.ts';
import { workflowAccess } from '../workflow.ts';
import type { Principal, SessionOptions, Turns } from './turns.ts';

function requireWorkflowHost(principal: Principal): void {
  if (principal.kind !== 'user') throw refused(403, '工作流会话仅限主机用户。', { ok: false, outcome: 'refused' });
}

export function createWorkflowSessions(options: SessionOptions, store: SessionStore,
  { close, hostOf, sessionBusy }: Pick<Turns, 'close' | 'hostOf' | 'sessionBusy'>, harnessAvailable: (harness: Harness) => Promise<boolean>,
  { firstHarness, archiveStarted }: { firstHarness(access: Access): Promise<Harness | undefined>; archiveStarted(item: Session): Promise<void> }) {
  function workflowSessionBy(id: string): Session | undefined {
    for (const item of store.sessions.values()) {
      if (item.workflow?.id === id && !item.taking && !item.handedTo) return item;
    }
  }
  function workflowInfo(item: Session) {
    return { success: true, sessionId: item.id, harness: item.harness, cwd: item.cwd };
  }
  function workflowView(item: Session): WorkflowSessionView {
    const status = hostOf(item.id)?.status();
    return {
      id: item.id, workflowId: item.workflow!.id, harness: item.harness, cwd: item.cwd,
      name: item.title ?? item.firstMessage ?? '新会话', archived: item.archived === true,
      createdAt: item.createdAt, modified: store.modified(item), lastMessageAt: store.lastMessageAt(item),
      interrupted: status?.interrupted ?? item.inFlight, inFlight: item.inFlight,
    };
  }
  function refuseWorkflowHarness(harness: Harness): void {
    const reason = harness === 'antigravity' ? agyNetworkRefusal('off') : undefined;
    if (reason) throw refused(409, reason, { ok: false, outcome: 'refused' });
  }

  async function harnessFor(wanted: Harness | undefined): Promise<Harness> {
    if (wanted) {
      if (!await harnessAvailable(wanted)) throw refused(503, 'Session harness is unavailable.');
      return wanted;
    }
    const first = await firstHarness(workflowAccess());
    if (!first) throw refused(409, '没有可用的 Harness，请先在设置中安装', { ok: false, outcome: 'refused' });
    return first;
  }

  async function ensureWorkflowSession(principal: Principal, input: Record<string, unknown>) {
    requireWorkflowHost(principal);
    const { harness: wanted } = input;
    if (wanted !== undefined && !isHarness(wanted)) throw refused(400, 'Expected a supported harness.');
    if (wanted) refuseWorkflowHarness(wanted);
    const key = { id: input.id };
    if (!validWorkflowKey(key)) throw refused(400, 'Invalid workflow session binding.');
    const copyDir = () => {
      const cwd = authorizedCwd('/', options.workflowCopyDir?.(key.id));
      if (!cwd) throw refused(409, '工作流副本已不存在，会话未创建。', { ok: false, outcome: 'refused' });
      return cwd;
    };
    copyDir();
    const existing = workflowSessionBy(key.id);
    if (existing) {
      refuseWorkflowHarness(existing.harness);
      if (existing.archived) throw refused(409, '工作流会话已归档，不能继续使用。', { ok: false, outcome: 'refused' });
      return workflowInfo(existing);
    }
    const harness = await harnessFor(wanted);
    const cwd = copyDir();
    const again = workflowSessionBy(key.id);
    if (again) {
      refuseWorkflowHarness(again.harness);
      if (again.archived) throw refused(409, '工作流会话已归档，不能继续使用。', { ok: false, outcome: 'refused' });
      return workflowInfo(again);
    }
    const created = store.create(harness, cwd, options.initialOptions?.(harness),
      { kind: 'workflow', workflow: key });
    return workflowInfo(created);
  }

  function workflowSessions(principal: Principal, input: Record<string, unknown> = {}): WorkflowSessionView[] {
    requireWorkflowHost(principal);
    const id = typeof input.id === 'string' && input.id ? input.id : undefined;
    return [...store.sessions.values()]
      .filter(item => item.kind === 'workflow' && (id === undefined || item.workflow?.id === id) && (input.includeArchived === true || !item.archived))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(workflowView);
  }

  function workflowBindings(principal: Principal) {
    requireWorkflowHost(principal);
    return [...store.sessions.values()]
      .filter(item => item.kind === 'workflow' && !item.archived)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(item => ({ id: item.workflow!.id, sessionId: item.id }));
  }

  async function archiveWorkflowSession(principal: Principal, input: Record<string, unknown>) {
    requireWorkflowHost(principal);
    const item = typeof input.sessionId === 'string' ? store.sessions.get(input.sessionId)
      : typeof input.id === 'string' ? workflowSessionBy(input.id) : undefined;
    if (!item || item.kind !== 'workflow') throw refused(404, 'Workflow session not found.', { ok: false, outcome: 'refused' });
    if (item.archived) return { ok: true, sessionId: item.id };
    if (sessionBusy(item.id)) throw refused(409, '会话正在运行，不能归档。', { ok: false, outcome: 'refused' });
    if (hostOf(item.id)) await close(item.id);
    const current = store.sessions.get(item.id);
    if (!current) throw refused(404, 'Workflow session not found.', { ok: false, outcome: 'refused' });
    if (sessionBusy(current.id)) throw refused(409, '会话正在运行，不能归档。', { ok: false, outcome: 'refused' });
    if (!current.archived) store.update(current, { archived: true });
    await archiveStarted(current);
    return { ok: true, sessionId: current.id };
  }

  return { ensureWorkflowSession, workflowSessions, workflowBindings, archiveWorkflowSession };
}
