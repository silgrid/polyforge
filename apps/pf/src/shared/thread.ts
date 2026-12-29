import type { api } from '@polyforge/contract/host';
import type { Writer } from '../kernel/flag.ts';

const authorOf = (c: api.ThreadComment): string => c.author_name + (c.ai_drafted ? ' (AI-drafted)' : '');
const body = (text: string, indent: string): string => text.split('\n').map(line => `${indent}${line}\n`).join('');

export function renderThread(thread: readonly api.ThreadComment[], indent: string): string {
  return `${indent}comments: ${thread.length}\n` + thread.map(c =>
    `${indent}  ${c.id}  ${c.created_at}  ${authorOf(c)}${c.reply_to ? `  reply-to ${c.reply_to}` : ''}\n${body(c.body, `${indent}    `)}`).join('');
}

export function renderComment(w: Writer, c: { id: string; created_at: string; body: string; reply_to?: string }, author: string): void {
  w.write(`comment ${c.id}\n  author:   ${author}\n  created:  ${c.created_at}\n${c.reply_to ? `  reply-to: ${c.reply_to}\n` : ''}  body:\n${body(c.body, '    ')}`);
}

export const renderThreadComment = (w: Writer, c: api.ThreadComment): void => renderComment(w, c, authorOf(c));
