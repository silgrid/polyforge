import type { SystemNotice } from '@polyforge/contract';
import { clip, PfError } from '@polyforge/kernel';
import type { createMailbox, LocalAddress, Message } from './mailbox/index.ts';

export type NoticePorts = {
  mailbox: Pick<ReturnType<typeof createMailbox>, 'notices' | 'letter' | 'local' | 'now'>;
  session(id: string): { name?: string } | undefined;
};
type Said = Omit<SystemNotice, 'id' | 'at' | 'read'>;

const readKeptMs = 7 * 24 * 60 * 60_000;
export const reasons: Record<string, string> = {
  'session-not-found': '收信的会话已经不在了。', 'session-archived': '收信的会话已经归档了。',
  'ticket-ended': '那张工单已经结束了。', 'dispatch-ended': '那一步已经结束了。', 'stale-generation': '启动智能体已经换了一个。', 'delivery-failed': '没有写明原因。',
};
const quoted = (name: string | undefined) => name ? `「${name}」` : undefined;

export function createNotices({ mailbox, session }: NoticePorts) {
  const sessionOf = (address: string) => address.startsWith('session:') ? mailbox.now(address as LocalAddress).slice('session:'.length) : undefined;
  const nameOf = (id: string | undefined) => id && session(id)?.name;

  function unsent({ from, toName, text, sent }: Message, letter: string, reason: string, words: boolean): Said {
    const writer = sessionOf(from)!, name = quoted(nameOf(writer)), to = quoted(toName);
    const about = to ? `写给${to}：` : words ? `「${clip(text.trim().split('\n', 1)[0]!, 30)}」：` : '';
    return { title: `${name ?? '一个会话写的'}信没送到`, reason: `${about}${reason}`, ...(session(writer) ? { place: { session: writer, letter } } : { why: '写信的会话已经不在了，打不开。' }),
      letter: { at: sent!.at, to: to ?? (sent!.to.startsWith('session:') ? '一个会话' : sent!.to), ...(words && { text }), ...(name && { from: name }) } };
  }
  function undelivered(letter: string, reason: string, words: boolean): Said {
    const found = mailbox.letter(letter);
    if (!found) return { title: '一封信没送到', reason };
    const { at, text, to, toName, from, sender, aihub } = found, reader = sessionOf(to), name = quoted(nameOf(reader) ?? toName);
    const writer = [sender?.own ? undefined : sender?.owner, quoted(sender?.name ?? nameOf(sessionOf(from)))].filter(Boolean).join('的');
    return { title: `${aihub ? '别处的来信' : '你的话'}没送进${name ?? '会话'}`, reason,
      letter: { at, ...(words && { text }), ...(writer && { from: writer }), ...(name && { to: name }), ...(reader && { reader }) } };
  }
  function said(row: Message, words: boolean): Said {
    const { id, hub, project, ref, workItem, slug, reason: given, text } = row, wi = ref?.wi ?? workItem;
    const [kind, letter] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)], reason = given === undefined ? text : reasons[given] ?? given;
    if (kind === 'unsent') return unsent(row, letter, reason, words);
    if (kind === 'failure') return undelivered(letter, reason, words);
    if (kind === 'event-delivery') return { title: `${quoted(row.toName) ?? '智能体'}事件没送到`, reason };
    if (kind === 'automation-failed') {
      const split = letter.lastIndexOf(':');
      const automation = split > 0 ? letter.slice(0, split) : letter;
      return {
        title: `自动化「${slug ?? automation}」运行失败`,
        reason,
        ...(automation && { place: { automation } }),
      };
    }
    const about = { 'ready-wait': '没跑起来', 'answer-lost': '你的答复没送到' }[kind];
    return !about ? { title: '系统通知', reason }
      : { title: `${slug ?? wi} ${about}`, reason,
        ...(wi && hub && project ? { place: { profile: hub, project, wi, ...(slug && { slug }) } } : { why: '这条旧通知没有记下是哪个 AIHub，打不开这张工单。' }) };
  }

  return {
    list: (words: boolean): SystemNotice[] => mailbox.notices('').filter(({ read, at }) => !read || Date.now() - Date.parse(at) < readKeptMs)
      .sort((a, b) => b.at.localeCompare(a.at)).map(row => ({ id: row.id, at: row.at, read: row.read, ...said(row, words) })),
    async read(id: string): Promise<void> {
      if (!mailbox.notices(id).some(row => row.id === id)) throw new PfError('CORE-404', '找不到这条通知。');
      await mailbox.local({ kind: 'user' }).read(id);
    },
  };
}
export type Notices = ReturnType<typeof createNotices>;
