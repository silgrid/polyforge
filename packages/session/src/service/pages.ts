import { existsSync, unlinkSync } from 'node:fs';
import { failure as refused, PfError } from '@polyforge/kernel';
import { backgroundId, harnessFacts, matchWorkspace } from '@polyforge/contract';
import { authorizedCwd } from '@polyforge/settings/service';
import { isHarness, maxSessionTitle, validId, validTitle, type Harness, type Session, type SessionStore } from '../store.ts';
import { claudeTranscript } from '../adapters/claude-fork.ts';
import type { ImageAttachment } from '../adapters/types.ts';
import { claudeBackgroundTranscript } from '../claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, removePiBackground, stopPiBackground } from '../pi-background.ts';
import { steerMessage, steerPiSubagent } from '../pi-steer.ts';
import { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from '../pi-worktree.ts';
import { forkSession, rewindSession } from '../fork.ts';
import { claudeConfigDir } from '../runtime/spawn/index.ts';
import { admissionDeferredFailure, admissionFailure, requireWorkflowHostSession, type Principal, type Ref, type SessionOptions, type Turns } from './turns.ts';

// The write routes' refusals carry {ok, outcome} and the agent commands' {accepted: false}, the page's exact shape, as
// PfError extras; the station's route maps them to its HTTP answers.
export function createPages(options: SessionOptions, store: SessionStore,
  { admit, drop, hostFor, hostOf, sessionBusy }: Pick<Turns, 'admit' | 'drop' | 'hostFor' | 'hostOf' | 'sessionBusy'>,
  harnessAvailable: (harness: Harness) => Promise<boolean>) {
  const harnessFact = (harness: Harness) => options.facts?.[harness] ?? harnessFacts[harness];
  const workspaceRoot = () => (typeof options.workspace === 'function' ? options.workspace() : options.workspace);
  const registry = options.workspaces;
  const worktreeRoots = () => registry?.roots?.() ?? workspaceRoot();
  const removedText = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';

  function busyHolds(path: string): string[] {
    const lines = [...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined).flatMap(session => {
      const host = hostOf(session.id);
      const status = host?.status();
      const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
      return (status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning)
        ? [`会话「${title}」正在运行，请先停止。`] : [];
    });
    const terminals = options.busyOutside?.(path);
    return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
  }

  /** Closes every open session in a workspace that is being deregistered: timers alone do not hold it back (busyHolds). */
  async function stopInside(path: string): Promise<void> {
    await Promise.all([...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined)
      .map(session => hostOf(session.id)?.stopFor('注销')));
  }

  /** A session the owner has not marked seen since this service began has no `seenAt`: the list reports its latest
   * message time when this service first listed it, so only messages after that read as unread (nothing is written). */
  const seenSince = new Map<string, number>();

  function rows(_principal: Principal) {
    const root = workspaceRoot();
    // Each lookup reads config.toml, and the sessions share a few directories.
    const places = new Map<string, { workspace: string | null; deleted?: string }>();
    const runningSessionIds: string[] = [];
    const awaitingSessionIds: string[] = [];
    const backgroundSessionIds: string[] = [];
    // Step sessions stay reachable through their ticket's transcript, not the sidebar.
    const sessions = [...store.sessions.values()].filter(session => !session.kind && session.dispatch !== 'step').sort((a, b) => b.createdAt - a.createdAt).map(session => {
      const status = hostOf(session.id)?.status();
      if (status?.running) runningSessionIds.push(session.id);
      if (status?.awaitingInput) awaitingSessionIds.push(session.id);
      if (status?.background) backgroundSessionIds.push(session.id);
      let place = places.get(session.cwd);
      if (!place) places.set(session.cwd, place = { workspace: registry?.of(session.cwd) ?? null, deleted: registry?.deletedAt(session.cwd) });
      const { workspace, deleted } = place;
      const lastMessageAt = store.lastMessageAt(session);
      if (session.seenAt === undefined && !seenSince.has(session.id)) seenSince.set(session.id, lastMessageAt);
      return {
        id: session.id, cwd: session.cwd, harness: session.harness, createdAt: session.createdAt, modified: store.modified(session),
        name: session.title ?? session.firstMessage ?? '新会话', archived: session.archived === true,
        ...(session.public && { public: true }), lastMessageAt, messageCount: store.messageCount(session), seenAt: session.seenAt ?? seenSince.get(session.id), interrupted: status?.interrupted ?? session.inFlight,
        // Outside the registered workspaces and the root, a deleted workspace's name marks read-only history.
        workspace, general: session.cwd === root,
        ...(deleted && { deletedWorkspace: deleted }),
      };
    });
    return { sessions, runningSessionIds, awaitingSessionIds, backgroundSessionIds, defaultCwd: root };
  }

  /** POST /api/agent/new (`ensure_session`). */
  async function ensure(_principal: Principal, input: Record<string, unknown>) {
    if (!isHarness(input.harness)) throw refused(400, 'Expected ensure_session and a supported harness.');
    const cwd = authorizedCwd('/', input.cwd);
    if (!cwd) throw refused(403, 'Working directory must resolve inside the workstation workspace.');
    const root = workspaceRoot();
    if (cwd !== root && (!registry?.of(cwd) || registry.protectedPath(cwd))) {
      throw refused(403, '会话只能建在工作空间或主机根目录。');
    }
    if (registry?.disabledAt(cwd)) throw refused(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
    if (!await harnessAvailable(input.harness)) throw refused(503, 'Session harness is unavailable.');
    const created = store.create(input.harness, cwd, options.initialOptions?.(input.harness));
    return { success: true, sessionId: created.id, harness: created.harness, cwd };
  }

  /** DELETE /api/sessions/<id>: removes a session nobody used — no message, no history, nothing running. Its
   * directory stays, and so does a terminal running there. */
  function removeUnused(_principal: Principal, { id }: Ref) {
    const item = store.sessions.get(id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const host = hostOf(id);
    const status = host?.status();
    if (status?.running || status?.awaitingInput || host?.held) {
      throw refused(409, '会话正在运行，不能删除。', { ok: false, outcome: 'refused' });
    }
    if (!store.unused(item)) throw refused(409, '会话已有消息，不能删除。', { ok: false, outcome: 'refused' });
    drop(id);
    return { ok: true, sessionId: id };
  }

  /** PATCH /api/sessions/<id> with exactly one key. An archive stops what the session runs first, as a delete does; a
   * restore starts nothing. `seenAt` only moves forward and never past now. */
  async function patch(_principal: Principal, input: Record<string, unknown> & Ref) {
    const keys = Object.keys(input).filter(key => key !== 'id');
    if (keys.length !== 1 || !['name', 'archived', 'public', 'seenAt'].includes(keys[0]!)) {
      throw refused(400, '请只修改会话名称、归档状态、是否公开或已读位置中的一项。', { ok: false, outcome: 'refused' });
    }
    const item = store.sessions.get(input.id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const key = keys[0]!;
    if (key === 'name') {
      if (typeof input.name !== 'string') throw refused(400, '会话名称无效。', { ok: false, outcome: 'refused' });
      const name = input.name.trim();
      if (name && !validTitle(name)) throw refused(400, `会话名称须为一行文字，最多 ${maxSessionTitle} 个字符。`, { ok: false, outcome: 'refused' });
      if ((name || undefined) !== item.title) store.update(item, { title: name || undefined });
    } else if (key === 'archived') {
      if (typeof input.archived !== 'boolean') throw refused(400, '归档状态无效。', { ok: false, outcome: 'refused' });
      if (!input.archived && item.archived === true && item.kind === 'workflow' && !existsSync(item.cwd)) {
        throw refused(409, '工作流已删除，归档会话不能恢复。', { ok: false, outcome: 'refused' });
      }
      if (input.archived && !item.archived) {
        // Marked first: what waits for the session's turn to end (a letter, a draft) finds it archived, not free.
        store.update(item, { archived: true });
        try { await hostOf(item.id)?.stopFor('归档'); }
        catch (error) { store.update(item, { archived: undefined }); throw error; }
      } else if (!input.archived && item.archived) store.update(item, { archived: undefined });
    } else if (key === 'public') {
      if (typeof input.public !== 'boolean') throw refused(400, '公开状态无效。', { ok: false, outcome: 'refused' });
      if (input.public && (item.kind || item.dispatch)) throw refused(409, '只有普通会话能公开给队友。', { ok: false, outcome: 'refused' });
      if (input.public !== (item.public === true)) store.update(item, { public: input.public || undefined });
    } else {
      const at = input.seenAt;
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) throw refused(400, '已读位置无效。', { ok: false, outcome: 'refused' });
      const seenAt = Math.min(at, Date.now());
      if (seenAt > (item.seenAt ?? 0)) store.update(item, { seenAt });
    }
    return { ok: true, sessionId: item.id, name: item.title ?? item.firstMessage ?? '新会话', archived: item.archived === true,
      ...(item.public && { public: true }), ...(item.seenAt !== undefined && { seenAt: item.seenAt }) };
  }

  /** POST /api/sessions/<id>/delete: its `sessions/<uuid>/` directory goes, with it Claude Code's own transcript or what
   * the Bundle's extensions kept of a Pi session's background work; the working directory is not touched. After stopFor
   * (at most 10 s) the checks and the removal run without awaiting, so a prompt that started meanwhile refuses the
   * delete. */
  async function erase(_principal: Principal, { id, removeWorktrees }: Ref & { removeWorktrees: boolean }) {
    const item = store.sessions.get(id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    await hostOf(id)?.stopFor('删除');
    // Before anything of the session goes: its agent records are what makes a worktree trusted for removal.
    if (removeWorktrees && item.harness === 'pi') {
      const roots = worktreeRoots();
      for (const { agentId } of await piSessionWorktrees(id, roots)) {
        try { await removePiSubagentWorktree(id, agentId, roots); }
        catch (error) {
          if (error instanceof PfError) throw refused(409, `会话未删除：${error.detail}`, { ok: false, outcome: 'refused' });
          throw error;
        }
      }
    }
    const transcript = item.harness === 'claude' ? (await claudeTranscript(id, claudeConfigDir()).catch(() => undefined))?.path : undefined;
    if (store.sessions.get(id) !== item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    if (sessionBusy(id)) throw refused(409, '会话又开始运行，未删除，请重试。', { ok: false, outcome: 'refused' });
    if (transcript) {
      try { unlinkSync(transcript); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refused(500, '无法删除 Claude Code 的会话文件，会话未删除。', { ok: false, outcome: 'refused' });
      }
    }
    drop(id);
    // The session is gone either way; background work left behind is only disk space.
    if (item.harness === 'pi') await removePiBackground(id).catch(() => undefined);
    return { ok: true, sessionId: id };
  }

  /** The background task routes: `body` is read only where the branch reads one, after its checks passed. */
  async function background(_principal: Principal, call: {
    session: Session; task: string; part: string; method: string; tail?: string; maxBytes?: string; before?: string;
    body?: () => Promise<unknown>; verify(): void;
  }) {
    const { session, task: taskId, part, method, verify, body } = call;
    const { id } = session;
    requireWorkflowHostSession(_principal, session);
    if (session.harness === 'claude' && (part === 'output' || part === 'transcript' || part === 'stop' || part === 'detach')) {
      if (part === 'detach') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个子 Agent。');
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
      // A task id goes to Claude only as one of its own ids are written.
      if (part === 'output' && !backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
      // Claude serves only the tail of a command's output: `before` and `maxBytes` are taken and answered with it.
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
        throw refused(409, '子 Agent 已经结束或不接受插话。', { ok: false, outcome: 'refused' });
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

  /** GET /api/sessions/<id>/worktrees. */
  async function worktrees(_principal: Principal, { session }: { session: Session }, verify: () => void) {
    requireWorkflowHostSession(_principal, session);
    const rows = session.harness === 'pi' ? await piSessionWorktrees(session.id, worktreeRoots()) : [];
    verify();
    return { worktrees: rows };
  }

  /** POST /api/agent/<id>. `verify` is the login recheck, `admitWrite` the maintenance gate. */
  async function command(_principal: Principal, call: {
    session: Session; input: Record<string, unknown> & { type?: unknown }; images: readonly ImageAttachment[];
    sendId?: string; verify(): void; admitWrite(): void;
  }) {
    const { session, input, images, sendId, verify, admitWrite } = call;
    requireWorkflowHostSession(_principal, session);
    const host = hostFor(session);
    if (input.type === 'get_harness_options') {
      return await host.harnessOptions(input.catalog === true, verify);
    }
    if (registry?.deletedAt(session.cwd)) throw refused(409, removedText, { accepted: false });
    admitWrite();
    switch (input.type) {
      // The composer's 「/」 palette; a Pi session's own Pi answers, so it may start here as 恢复 starts it.
      case 'get_commands':
        if (Object.keys(input).length !== 1) throw refused(400, 'get_commands takes no other field.', { accepted: false });
        return { ...await host.commands(verify) };
      case 'set_harness_options':
        return await host.configureHarness(input.change, verify);
      case 'fork': {
        if (session.kind === 'workflow') throw refused(400, '工作流会话不能分叉。', { accepted: false });
        const facts = harnessFact(session.harness);
        if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support fork.`, { accepted: false });
        const { entryId } = input;
        if (!validId(entryId)) throw refused(400, 'Invalid fork point.', { accepted: false });
        const pending = host.fork(forkVerify => forkSession(store, session, entryId as string, () => {
          verify();
          forkVerify();
        }));
        options.onFork?.(pending);
        const child = await pending;
        return { success: true, sessionId: child.id, harness: child.harness, cwd: child.cwd };
      }
      case 'prompt': {
        const message = input.message;
        // The page's request ID names the message it echoes (host.ts stamp); the route has checked it.
        if (typeof message !== 'string' || message.length > 100_000 || message.includes('\0') ||
            (!message.trim() && !images.length)) {
          throw refused(400, 'Prompt is empty or invalid.', { accepted: false });
        }
        if (input.editOf !== undefined) {
          const facts = harnessFact(session.harness);
          if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support message edit.`, { accepted: false });
          if (!validId(input.editOf) || input.streamingBehavior !== undefined) throw refused(400, 'Invalid message to edit from.', { accepted: false });
          const rowId = input.editOf;
          await host.edit(message, images, rowId, () => rewindSession(store, session, rowId), verify, sendId);
        } else if (input.streamingBehavior === undefined) {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}), source: 'user' });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}),
            source: 'user', mode: input.streamingBehavior });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else throw refused(400, 'Invalid prompt delivery mode.', { accepted: false });
        return { success: true };
      }
      case 'resume': await host.resume(); return { success: true };
      case 'abort': await host.abort(); return { success: true };
      case 'extension_ui_response':
        if (!validId(input.id)) throw refused(400, 'Invalid input request ID.');
        await host.answer(input.id as string, input);
        return { success: true };
      default: throw refused(400, 'Unsupported session command.', { accepted: false });
    }
  }

  return { busyHolds, stopInside, rows, ensure, removeUnused, patch, erase, background, worktrees, command,
    forgetSeen: (id: string) => { seenSince.delete(id); } };
}
