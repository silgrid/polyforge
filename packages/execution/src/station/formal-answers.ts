import { PfError } from '@polyforge/kernel';
import type { MailboxPorts, Message, Project, createMailbox } from '@polyforge/messaging';
import type { LedgerEntry } from '../index.ts';
import { ownerAnswers, recordOwnerAnswer } from './owner-answers.ts';

export type FormalCell = {
  root: string;
  guard?: { list(): Array<{ wi: string; lane?: unknown }>; ledger?(wi: string): LedgerEntry[] };
  placeCapsule?(wi: string): Promise<void>;
  ownerAnswerRecorded?(wi: string): void;
};

export function formalAnswers({ cellFor, mailbox }: {
  cellFor(profile: string): FormalCell | undefined;
  mailbox(): Pick<ReturnType<typeof createMailbox>, 'ingest'>;
}) {
  function formalRoot(scope: Project) {
    return cellFor(scope.hub)?.root;
  }

  function formalState(scope: Project, message: Message) {
    const wi = message.workItem ?? message.ref?.wi;
    const root = formalRoot(scope);
    if (!wi || !root) return undefined;
    return ownerAnswers(root, wi).find(answer => answer.id === message.id)?.state;
  }

  /** A capsule still to be made must not let a later answer pass an earlier one. */
  const keeping = new Map<string, Promise<unknown>>();

  async function persistFormal(input: {
    scope: Project;
    message: Message;
    run?: { wi: string; lane?: unknown };
    reason?: string;
  }) {
    const { scope, message, run, reason } = input;
    const cell = cellFor(scope.hub);
    const root = cell?.root;
    if (!root) return false;
    const wi = run?.wi ?? message.workItem ?? message.ref?.wi;
    if (!wi || !/^[A-Za-z0-9_.-]+$/.test(wi)) {
      throw new PfError('CORE-500', 'Cannot persist the owner answer without a work item.');
    }
    const keep = async () => {
      const found = run ?? cell?.guard?.list().find(row => row.wi === wi);
      const opened = !found && cell?.guard?.ledger?.(wi)[0]?.change;
      await cell.placeCapsule?.(wi);
      const written = recordOwnerAnswer(root, wi, {
        id: message.id,
        wi,
        project: message.project ?? scope.project,
        text: message.text,
        ...(message.by && { by: message.by }),
        at: message.at,
        ...(message.step && { step: message.step }),
        ...(message.dispatch?.round !== undefined && { round: message.dispatch.round }),
        ...(message.dispatch?.session && { session: message.dispatch.session }),
        ...(message.dispatch && { dispatch: message.dispatch }),
        ...(reason && { reason }),
        frozenLane: found?.lane ?? (opened && opened.kind === 'run.opened' ? opened.lane : null),
      });
      if (written) cell?.ownerAnswerRecorded?.(wi);
      return true;
    };
    const key = `${scope.hub}/${wi}`;
    const next = (keeping.get(key) ?? Promise.resolve()).then(keep, keep);
    keeping.set(key, next);
    try {
      return await next;
    } finally {
      if (keeping.get(key) === next) keeping.delete(key);
    }
  }

  const ports = {
    async recordFormal({ scope, message, run, reason }) {
      if (!formalRoot(scope)) throw new PfError('CORE-409', 'Execution cell is not ready.');
      await persistFormal({ scope, message, ...(run ? { run } : {}), ...(reason ? { reason } : {}) });
    },
    formalState({ scope, message }) {
      return formalState(scope, message);
    },
    formalUndelivered({ message, reason }) {
      const scope = message.hub && message.project ? { hub: message.hub, project: message.project } : undefined;
      if (!scope) throw new PfError('CORE-500', 'Cannot persist the owner answer without its project.');
      return persistFormal({ scope, message, reason });
    },
  } satisfies Pick<MailboxPorts, 'recordFormal' | 'formalState' | 'formalUndelivered'>;

  async function replyOwnerAnswer({ scope, mail, text }: { scope: Project; mail: Message; text: string }) {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) {
      throw new PfError('CORE-400', 'Invalid message text.');
    }
    const id = `reply:${mail.id}`;
    const message: Message = {
      id,
      from: 'owner',
      to: mail.from as Message['to'],
      text,
      at: new Date().toISOString(),
      read: true,
      status: 'delivered',
      hub: scope.hub,
      project: scope.project,
      scope,
      source: 'user',
      ...(mail.ref && { ref: mail.ref }),
      ...(mail.ref?.wi && { workItem: mail.ref.wi }),
      ...(mail.ref?.step && { step: mail.ref.step }),
    };
    if (!await persistFormal({ scope, message })) {
      throw new PfError('CORE-409', 'Execution cell is not ready.');
    }
    await mailbox().ingest(message);
    return { id };
  }

  return { persistFormal, ports, replyOwnerAnswer };
}
