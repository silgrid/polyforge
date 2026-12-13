import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/kernel';
import type { AihubClient } from '../aihub/index.ts';

interface CommentWrite {
  wi: string; ledgerSeq: number; step: string; round: number;
  decision: { action: string; target?: string; why: string; evidence?: string[]; perOwner?: string };
}

/** Station only. The guard ledger is the pending list; no step can declare a decision. */
export function decisionWrites(root: string, client: Pick<AihubClient, 'getWorkItemRaw' | 'addComment'>) {
  const tails = new Map<string, Promise<void>>();
  async function submit({ wi, ledgerSeq, step, round, decision }: CommentWrite) {
    const dir = join(root, wi);
    const path = join(dir, 'decision-comments.json');
    // Retries can arrive out of order; a high water mark would skip earlier failures.
    const sent: number[] = JSON.parse(await readFile(path, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '[]';
      throw err;
    }));
    if (sent.includes(ledgerSeq)) return;
    const marker = `[ledgerSeq=${ledgerSeq}] `;
    // After a lost POST reply the only receipt is in the append-only thread.
    const raw = await client.getWorkItemRaw(wi);
    if (!raw) throw new Error('Missing work item');
    const { comments }: { comments?: { body: string }[] | null } = JSON.parse(raw.toString());
    if (!comments?.some(c => c.body.startsWith(marker))) {
      const { action, target, why, evidence, perOwner } = decision;
      const body = [
        `${marker}${step}@${round} → ${action}${target ? ` ${target}` : ''}`, why,
        evidence?.length && `证据：${evidence.join(', ')}`, perOwner && `用户消息：${perOwner}`,
      ].filter(Boolean).join('\n\n');
      await client.addComment(wi, { body });
    }
    await mkdir(dir, { recursive: true });
    await writeAsync(path, Buffer.from(JSON.stringify([...sent, ledgerSeq])), 0o600);
  }
  return {
    async enqueue(input: CommentWrite) {
      const next = (tails.get(input.wi) ?? Promise.resolve()).catch(() => {}).then(() => submit(input));
      tails.set(input.wi, next);
      try { await next; }
      finally { if (tails.get(input.wi) === next) tails.delete(input.wi); }
    },
  };
}
