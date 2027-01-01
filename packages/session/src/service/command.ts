import { failure as refused } from '@polyforge/kernel';
import { harnessFacts, reloadable } from '@polyforge/contract';
import { isHarness, validId, type Harness, type Session, type SessionStore } from '../store.ts';
import { isInternalSession, isTryout } from '../internal-session.ts';
import { switchRefusal } from '../refusals.ts';
import type { ImageAttachment } from '../adapters/types.ts';
import { forkSession, rewindSession } from '../fork.ts';
import type { autoHandover } from './auto-handover.ts';
import type { handover } from './handover.ts';
import type { modelChain } from './model-chain.ts';
import {
  admissionDeferredFailure, admissionFailure, requireWorkflowHostSession,
  type Principal, type SessionOptions, type Turns,
} from './turns.ts';

type CommandDeps = Pick<Turns, 'admit' | 'hostFor' | 'hostOf' | 'exited' | 'settled' | 'refuseRetired' | 'notByPage'> & {
  options: SessionOptions;
  store: SessionStore;
  handOver: ReturnType<typeof handover>;
  auto: ReturnType<typeof autoHandover>;
  chain: ReturnType<typeof modelChain>;
  codexBinary(): Promise<string | undefined>;
  removedText: string;
  skippedNote(session: Session): string;
  press(session: Session): Promise<Session>;
  ending(item: Session, act: () => Promise<void>, why?: string): Promise<unknown>;
};

export function createCommand({
  options, store, admit, hostFor, hostOf, exited, settled, refuseRetired, notByPage,
  handOver, auto, chain, codexBinary, removedText, skippedNote, press, ending,
}: CommandDeps) {
  const harnessFact = (harness: Harness) => options.facts?.[harness] ?? harnessFacts[harness];
  const registry = options.workspaces;
  const messageText = (text: unknown): text is string => typeof text === 'string' && text.length <= 100_000 && !text.includes('\0');

  async function prompt(
    host: ReturnType<typeof hostFor>,
    { session, input, images, sendId, verify }: {
      session: Session;
      input: Record<string, unknown> & { type?: unknown };
      images: readonly ImageAttachment[];
      sendId?: string;
      verify(): void;
    },
  ) {
    if (session.handedTo) throw refused(409, '会话已交接给新会话。', { accepted: false, reason: 'lifecycle' });
    auto.goOn(session);
    const message = input.message;
    if (!messageText(message) || (!message.trim() && !images.length)) {
      throw refused(400, 'Prompt is empty or invalid.', { accepted: false });
    }
    if (session.butler && input.editOf === undefined) {
      refuseRetired(session);
      const taken = await options.spoken?.(session, {
        text: message,
        images: images.length > 0,
        queued: input.queued === true || input.streamingBehavior !== undefined,
        ...(typeof input.asked === 'number' && { asked: input.asked }),
      });
      if (taken) return { success: true, taken };
    }
    if (input.harness !== undefined) {
      const changed = (now: Session) => ({ success: true, sessionId: now.id, harness: now.harness, cwd: now.cwd });
      if (!isHarness(input.harness)) throw refused(400, '没有这个 Harness。', { accepted: false });
      if (sendId && store.stretches(session.id).some(id => store.sessions.get(id)!.switchedBy === sendId)) {
        return changed(session);
      }
      if (input.harness !== session.harness) {
        if (input.editOf !== undefined) {
          throw refused(409, '正在编辑旧消息，不能换 Harness，先取消编辑。', { accepted: false, reason: 'not-switched' });
        }
        const pending = handOver.change(
          session,
          input.harness,
          Array.isArray(input.stops) ? input.stops : undefined,
          { text: message, images, sendId },
          verify,
        );
        options.onFork?.(pending);
        const next = await pending.catch(error => {
          auto.idle(session.id);
          throw error;
        });
        auto.forget(session.id);
        chain.withdraw(session.id);
        options.onPrompt?.(next.id);
        return changed(next);
      }
    }
    if (chain.places.get(session.id)?.tried.length && store.unused(session)) host.note(skippedNote(session));
    if (input.editOf !== undefined) {
      const facts = harnessFact(session.harness);
      if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support message edit.`, { accepted: false });
      if (!validId(input.editOf) || input.streamingBehavior !== undefined) {
        throw refused(400, 'Invalid message to edit from.', { accepted: false });
      }
      const rowId = input.editOf;
      await host.edit(
        message,
        images,
        rowId,
        async () => rewindSession(store, session, rowId, message, await codexBinary()),
        verify,
        sendId,
      );
    } else if (input.streamingBehavior === undefined) {
      const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}), source: 'user' });
      if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
      if (result.outcome === 'refused') throw admissionFailure(result);
    } else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
      const result = await admit({
        id: session.id, text: message, images, ...(sendId ? { sendId } : {}),
        source: 'user', mode: input.streamingBehavior,
      });
      if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
      if (result.outcome === 'refused') throw admissionFailure(result);
    } else throw refused(400, 'Invalid prompt delivery mode.', { accepted: false });
    options.onPrompt?.(session.id);
    return { success: true };
  }

  async function command(_principal: Principal, call: {
    session: Session; input: Record<string, unknown> & { type?: unknown }; images: readonly ImageAttachment[];
    sendId?: string; verify(): void; admitWrite(): void;
  }) {
    const { session, input, images, sendId, verify, admitWrite } = call;
    requireWorkflowHostSession(_principal, session);
    const noSwitch = input.type === 'prompt' && input.harness !== undefined ? switchRefusal(session) : undefined;
    if (noSwitch) throw refused(409, noSwitch, { accepted: false, reason: 'not-switched' });
    if (
      handOver.changing(session.id)
      && (input.type !== 'prompt' || input.harness === undefined)
      && !['get_harness_options', 'get_commands', 'abort', 'extension_ui_response'].includes(String(input.type))
    ) {
      throw refused(409, '会话正在换 Harness，请稍后再试。', { accepted: false, reason: 'lifecycle' });
    }
    if (
      session.butler
      && !hostOf(session.id)
      && (input.editOf !== undefined || !['prompt', 'get_harness_options', 'get_commands', 'abort'].includes(String(input.type)))
    ) {
      throw notByPage();
    }
    const host = hostFor(session);
    if (input.type === 'get_harness_options') {
      return await host.harnessOptions(input.catalog === true, verify);
    }
    await exited(session.id);
    if (registry?.deletedAt(session.cwd)) throw refused(409, removedText, { accepted: false });
    admitWrite();
    switch (input.type) {
      case 'get_commands':
        if (Object.keys(input).length !== 1) throw refused(400, 'get_commands takes no other field.', { accepted: false });
        return { ...await host.commands(verify) };
      case 'set_harness_options': {
        const now = await host.configureHarness(input.change, verify);
        chain.withdraw(session.id);
        return now;
      }
      case 'fork': {
        if (session.kind === 'workflow') throw refused(400, '工作流会话不能分叉。', { accepted: false });
        if (isTryout(session)) throw refused(400, '试用会话不能分叉。', { accepted: false });
        const facts = harnessFact(session.harness);
        if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support fork.`, { accepted: false });
        const { entryId } = input;
        if (!validId(entryId)) throw refused(400, 'Invalid fork point.', { accepted: false });
        const pending = host.fork(async forkVerify => forkSession(store, session, entryId as string, () => {
          verify();
          forkVerify();
        }, await codexBinary()));
        options.onFork?.(pending);
        const child = await pending;
        return { success: true, sessionId: child.id, harness: child.harness, cwd: child.cwd };
      }
      case 'handover': {
        const { text, harness = session.harness } = input;
        if (session.kind || isInternalSession(session)) throw refused(400, '此会话不能交接。', { accepted: false });
        if (text === undefined) {
          auto.start(session);
          return { success: true };
        }
        if (!messageText(text) || !text.trim() || !isHarness(harness)) throw refused(400, '交接说明是空的或太长，或没有这个 Harness。', { accepted: false });
        const pending = auto.own(session, text, harness);
        options.onFork?.(pending);
        const { id: sessionId, harness: on, cwd } = await pending;
        return { success: true, sessionId, harness: on, cwd };
      }
      case 'cancel_handover':
        await auto.cancel(session);
        return { success: true };
      case 'prompt':
        return await prompt(host, { session, input, images, sendId, verify });
      case 'resume':
        await host.resume();
        return { success: true };
      case 'reload':
        if (session.kind || !reloadable(session.harness)) throw refused(400, '此会话不能重新加载插件和 MCP。', { accepted: false });
        await host.reload(verify);
        return { success: true };
      case 'abort': {
        const now = store.sessions.get(await settled(session.id))!;
        const stop = async () => hostOf(now.id)?.abort();
        await ending(now, stop);
        return { success: true };
      }
      case 'next_model': {
        const { id: sessionId, harness, cwd } = await press(session);
        return { success: true, sessionId, harness, cwd };
      }
      case 'extension_ui_response':
        if (!validId(input.id)) throw refused(400, 'Invalid input request ID.');
        await host.answer(input.id as string, input);
        return { success: true };
      default: throw refused(400, 'Unsupported session command.', { accepted: false });
    }
  }

  return command;
}
