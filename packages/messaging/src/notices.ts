import type { NoticePlace, SystemNotice } from '@polyforge/contract';
import { clip, PfError } from '@polyforge/kernel';
import type { createMailbox, LocalAddress, Message } from './mailbox/index.ts';

export type NoticePorts = {
  mailbox: Pick<ReturnType<typeof createMailbox>, 'notices' | 'letter' | 'local' | 'now'>;
  session(id: string): { name?: string } | undefined;
};
type Said = Omit<SystemNotice, 'id' | 'at' | 'read'>;

const readKeptMs = 7 * 24 * 60 * 60_000;
const reasons: Record<string, string> = {
  'session-not-found': '收信的会话已经不在了。', 'session-archived': '收信的会话已经归档了。',
  'ticket-ended': '那张票已经结束了。', 'dispatch-ended': '那一步已经结束了。', 'stale-generation': '票管家已经换了一个。', 'delivery-failed': '没有写明原因。',
};
const quoted = (name: string | undefined) => name ? `「${name}」` : undefined;

export function createNotices({ mailbox, session }: NoticePorts) {
  const sessionOf = (address: string) => address.startsWith('session:') ? mailbox.now(address as LocalAddress).slice('session:'.length) : undefined;
  const nameOf = (id: string | undefined) => id && session(id)?.name;

  function unsent(row: Message, letter: string, reason: string): Said {
    const { from, toName, text, at } = row, writer = sessionOf(from)!, name = quoted(nameOf(writer)), to = quoted(toName);
    return { title: `${name ?? '一个会话写的'}信没送到`, reason: `${to ? `写给${to}` : `「${clip(text.trim().split('\n', 1)[0]!, 30)}」`}：${reason}`,
      place: { session: writer, letter }, letter: { at, text, ...(name && { from: name }), ...(to && { to }) } };
  }
  function undelivered(letter: string, reason: string): Said {
    const { at, text, to, toName, from, sender, aihub } = mailbox.letter(letter)!, reader = sessionOf(to), name = quoted(nameOf(reader) ?? toName);
    const writer = [sender?.own ? undefined : sender?.owner, quoted(sender?.name ?? nameOf(sessionOf(from)))].filter(Boolean).join('的');
    return { title: `${aihub ? '别处的来信' : '你的话'}没送进${name ?? '会话'}`, reason,
      letter: { at, text, ...(writer && { from: writer }), ...(name && { to: name }), ...(reader && { reader }) } };
  }
  function said(row: Message): Said {
    const { id, hub, project, ref, workItem, slug, reason: given, text } = row, wi = ref?.wi ?? workItem;
    const [kind, letter] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)], reason = given === undefined ? text : reasons[given] ?? given;
    const place: NoticePlace | undefined = wi && hub && project ? { profile: hub, project, wi, ...(slug && { slug }) } : undefined;
    if (kind === 'unsent') return unsent(row, letter, reason);
    const about = { 'ready-wait': '没跑起来', 'answer-lost': '你的答复没送到' }[kind];
    return { ...(kind === 'failure' ? undelivered(letter, reason) : { title: about ? `${slug ?? wi} ${about}` : '系统通知', reason }), ...(place && { place }) };
  }

  return {
    list: (): SystemNotice[] => mailbox.notices('').filter(({ read, at }) => !read || Date.now() - Date.parse(at) < readKeptMs)
      .sort((a, b) => b.at.localeCompare(a.at)).map(row => ({ id: row.id, at: row.at, read: row.read, ...said(row) })),
    async read(id: string): Promise<void> {
      if (!mailbox.notices(id).some(row => row.id === id)) throw new PfError('CORE-404', '找不到这条通知。');
      await mailbox.local({ kind: 'user' }).read(id);
    },
  };
}
export type Notices = ReturnType<typeof createNotices>;
