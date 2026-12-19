import { decode, api, encodeDocument, marshal, OrderedObject } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import { parseCommandArgs, StringList, subFlags, type CliContext, type Verb } from '../../kernel/index.ts';

import { finish, finishRead, finishLine, printTable } from '../../render/index.ts';
import { msgAck, msgContacts, msgConversations, msgGroupAdd, msgGroupCreate, msgGroupDelete, msgGroupLeave, msgMembers, msgMessages, msgSend, msgShow } from '@polyforge/messaging';
import { socket } from '@polyforge/contract';
import { stationClient } from '@polyforge/execution';
import { withStationSession } from '../../transport/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import { stepAccessRefusal } from '../../kernel/stepctx.ts';
import type { Writer } from '../../kernel/flag.ts';
import { padRunes } from '../../render/index.ts';

const actions = 'send|list|members|group|ack|show|contacts';

const msgVerb: Verb = {
  usage: 'pf msg send --to <address> --title <text> [--option <label>]... [--about-wi <wi>] [--project NAME]\n' +
    '       pf msg inbox [--since <id>] [--unread] [--project NAME] | pf msg ack --id <id> [--reply <text>] [--project NAME]\n' +
    '       pf msg send (--to <user> | --conversation <id>) --text <text> [--about-wi <wi>] [--reply-to <msg>]\n' +
    '       pf msg list [--conversation <id>] [--after <seq>] [--before <seq>] [--limit N]\n' +
    '       pf msg members <conversation>\n' +
    '       pf msg group create --name <name> --member <user> [--member <user> ...]\n' +
    '       pf msg group add <conversation> --member <user> [--member <user> ...]\n' +
    '       pf msg group leave <conversation>\n' +
    '       pf msg group delete <conversation>\n' +
    '       pf msg ack <conversation> [--seq N]\n' +
    '       pf msg show <id>\n' +
    '       pf msg contacts',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error(`msg: expected ${actions}`);
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'send': {
        const f = subFlags(cli, 'msg send');
        const to = f.string('to', '', 'recipient human user id (its direct conversation)');
        const conv = f.string('conversation', '', 'conversation id you are a member of (a group\'s address)');
        const text = f.string('text', '', 'message text (<=4096 bytes)');
        const about = f.string('about-wi', '', 'optional work-item anchor (never a route)');
        const replyTo = f.string('reply-to', '', 'optional message id in the same conversation');
        const title = f.string('title', '', 'question for the owner');
        const project = f.string('project', '', 'mailbox project');
        const options = new StringList();
        f.var(options, 'option', 'answer label');
        const left = parseCommandArgs(f, rest);
        if (cli.step && to.value !== 'butler') throw stepAccessRefusal('msg', cli.env);
        if (to.value !== '' && conv.value !== '') throw new Error('msg send: --to and --conversation are exclusive');
        if (/^(?:owner(?:@|$)|butler(?:$|:)|session:)/.test(to.value)) {
          if (left.length || replyTo.value || !(text.value || title.value)) throw new Error('msg send: expected a message or question');
          const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgSend, { body: {
            to: to.value, text: [title.value, text.value].filter(Boolean).join('\n'), project: project.value || undefined,
            ref: about.value ? { wi: about.value } : undefined,
            options: options.items.length ? options.items.map((label, i) => ({ id: String(i + 1), label })) : undefined,
          } });
          return finishRead(cli, raw, JSON.parse, m => cli.stdout.write(`sent ${m.id} to ${to.value}\n`));
        }
        if (title.value || project.value || options.items.length) throw new Error('msg send: mailbox options need an address');
        if (left.length !== 0 || (to.value === '' && conv.value === '') || text.value === '') throw new Error('msg send: --to (or --conversation) and --text are required');
        const raw = await msgSend(await cli.opContext(), { to: to.value, conversation_id: conv.value, text: text.value, about_wi: about.value, reply_to: replyTo.value });
        finishRead(cli, raw, source => decode(api.Message, source), (m) => {
          if (conv.value !== '') cli.stdout.write(`sent ${m.id ?? ''} to conversation ${m.conversation_id ?? ''}\n`);
          else cli.stdout.write(`sent ${m.id ?? ''} to ${to.value} (conversation ${m.conversation_id ?? ''})\n`);
        });
        return;
      }
      case 'members': {
        if (rest.length !== 1) throw new Error('msg members: expected exactly one conversation id');
        const raw = await msgMembers(await cli.opContext(), { conversation: rest[0]! });
        finishRead(cli, raw, source => decode(api.Conversation, source), (c) => renderMembers(cli.stdout, c));
        return;
      }
      case 'group':
        return msgGroup(cli, rest);
      case 'list': {
        const f = subFlags(cli, 'msg list');
        const conv = f.string('conversation', '', 'conversation id (without it: list conversations)');
        const after = f.int64('after', 0, 'only messages with seq above this cursor');
        const before = f.int64('before', 0, 'only messages with seq below this cursor (backward page)');
        const limit = f.int('limit', 0, 'page size (default 50, max 200)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0) throw new Error('msg list: no positional arguments');
        if (conv.value !== '') {
          // every cursor and the page size go out exactly as typed (Go int64/int: never through a JS number)
          const raw = await msgMessages(await cli.opContext(), { conversation: conv.value, after: after.value, before: before.value, limit: limit.big });
          finishRead(cli, raw, source => decode(api.MessagePage, source), (p) => renderMessages(cli.stdout, p.messages));
          return;
        }
        const raw = await msgConversations(await cli.opContext());
        finishRead(cli, raw, source => decode(api.ConversationsAnswer, source), (l) => renderConversations(cli.stdout, l.conversations));
        return;
      }
      case 'inbox': {
        const f = subFlags(cli, 'msg inbox');
        const since = f.string('since', '', 'message cursor');
        const project = f.string('project', '', 'mailbox project');
        const unread = f.bool('unread', false, 'only unread messages');
        if (parseCommandArgs(f, rest).length) throw new Error('msg inbox: no positional arguments');
        const query = new URLSearchParams();
        if (project.value) query.set('project', project.value);
        if (since.value) query.set('since', since.value);
        if (unread.value) query.set('unread', 'true');
        const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgInbox, { query });
        cli.stdout.write(raw.toString() + '\n');
        return;
      }
      case 'ack': {
        const f = subFlags(cli, 'msg ack');
        if (rest.some(arg => /^--?id(?:=|$)/.test(arg))) {
          const id = f.string('id', '', 'mailbox message id');
          const project = f.string('project', '', 'mailbox project');
          const reply = f.string('reply', '', 'answer');
          const left = parseCommandArgs(f, rest);
          if (!id.value || left.length) throw new Error('msg ack: expected --id for mailbox');
          const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgAck, { body: { id: id.value, reply: reply.value || undefined, project: project.value || undefined } });
          return finishLine(cli, raw, `acknowledged ${id.value}\n`);
        }
        const seq = f.int64('seq', 0, 'sequence to acknowledge (without it: the newest message)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1) throw new Error('msg ack: expected exactly one conversation id');
        // without --seq the newest sequence is read first; an explicit --seq
        // (0 or negative included) is forwarded unchanged — the server is the one bound enforcer (CORE-400)
        const a = await msgAck(await cli.opContext(), { conversation: left[0]!, seq: f.changed('seq') ? seq.value : undefined });
        finishLine(cli, a.payload, `acknowledged ${left[0]!} through seq ${String(a.seq)}\n`);
        return;
      }
      case 'show': {
        if (rest.length !== 1) throw new Error('msg show: expected exactly one message id');
        const raw = await msgShow(await cli.opContext(), { id: rest[0]! });
        finishRead(cli, raw, source => decode(api.Message, source), (m) => renderMessages(cli.stdout, [m]));
        return;
      }
      case 'contacts': {
        if (rest.length !== 0) throw new Error('msg contacts: no arguments');
        const cells = await cli.candidateCells();
        if (cells !== null && cells.length > 1) return contactsAcrossCells(cli, cells);
        const { plan } = await cli.routedCellMapping();
        const raw = Buffer.from(marshal(api.ProjectMemberContacts, await msgContacts(await cli.opContext(), { projects: plan.projects() })));
        finishRead(cli, raw, source => decode(api.ProjectMemberContacts, source), (a) => {
          let b = '';
          for (const c of a.contacts ?? []) b += `${c.id ?? ''}  ${msgText(c.display_name)}\n`;
          cli.stdout.write(b);
        });
        return;
      }
      default:
        // the refusal never echoes the typed action: an unknown word must not
        // read back as if pf offered it (w93: no name-resolution surface)
        throw new Error(`msg: unknown action (expected ${actions})`);
    }
  },
};

/** Go msgGroup: `pf msg group create|add|leave|delete`; every answer is the server payload. */
async function msgGroup(cli: CliContext, args: string[]): Promise<void> {
  if (args.length === 0) throw new Error('msg group: expected create|add|leave|delete');
  const [sub, ...rest] = args as [string, ...string[]];
  switch (sub) {
    case 'create': {
      const f = subFlags(cli, 'msg group create');
      const name = f.string('name', '', 'group name (one line, <=128 bytes)');
      const members = new StringList();
      f.var(members, 'member', 'human user id to add (repeatable; you are always a member)');
      const left = parseCommandArgs(f, rest);
      if (left.length !== 0 || name.value === '' || members.items.length === 0) throw new Error('msg group create: --name and at least one --member are required');
      const raw = await msgGroupCreate(await cli.opContext(), { name: name.value, members: members.items });
      finishRead(cli, raw, source => decode(api.Conversation, source), (c) => cli.stdout.write(`created group ${c.id ?? ''} ${diagnosticString(msgText(c.name))} with ${(c.members ?? []).length} member(s)\n`));
      return;
    }
    case 'add': {
      const f = subFlags(cli, 'msg group add');
      const members = new StringList();
      f.var(members, 'member', 'human user id to add (repeatable)');
      const left = parseCommandArgs(f, rest);
      if (left.length !== 1 || members.items.length === 0) throw new Error('msg group add: expected one conversation id and at least one --member');
      const raw = await msgGroupAdd(await cli.opContext(), { conversation: left[0]!, members: members.items });
      finishRead(cli, raw, source => decode(api.Conversation, source), (c) => cli.stdout.write(`group ${c.id ?? ''} now has ${(c.members ?? []).length} member(s)\n`));
      return;
    }
    case 'leave': {
      if (rest.length !== 1) throw new Error('msg group leave: expected exactly one conversation id');
      finishLine(cli, await msgGroupLeave(await cli.opContext(), { conversation: rest[0]! }), `left group ${rest[0]!}\n`);
      return;
    }
    case 'delete': {
      if (rest.length !== 1) throw new Error('msg group delete: expected exactly one conversation id');
      finishLine(cli, await msgGroupDelete(await cli.opContext(), { conversation: rest[0]! }), `deleted group ${rest[0]!}\n`);
      return;
    }
    default:
      throw new Error('msg group: unknown action (expected create|add|leave|delete)');
  }
}

interface CellContact {
  id: string;
  display_name: string;
  cell: string;
}
/**
 * In a shared directory, read each candidate Cell's contacts through its own
 * connection (a user id is one Hub's, so the same id in two Cells is two
 * people), every row naming its Cell (a CELL column; `cell` in --json).
 */
async function contactsAcrossCells(cli: CliContext, cells: readonly string[]): Promise<void> {
  const doc: { contacts: CellContact[] } = { contacts: [] };
  for (const profile of cells) {
    const cctx = cli.forCell(profile);
    let plan;
    try {
      ({ plan } = await cctx.routedCellMapping());
    } catch (e) {
      throw new WrappedError(`msg contacts: Cell ${profile}: `, e);
    }
    for (const c of (await msgContacts(await cctx.opContext(), { projects: plan.projects() })).contacts ?? []) {
      doc.contacts.push({ id: c.id, display_name: c.display_name, cell: profile });
    }
  }
  const raw = Buffer.from(encodeDocument({ contacts: doc.contacts.map(c => new OrderedObject([
    ['id', c.id ?? ''], ['display_name', c.display_name ?? ''], ['cell', c.cell],
  ])) }));
  finish(cli, raw, () => printTable(cli.stdout, ['CELL', 'ID', 'NAME'], doc.contacts.map((c) => [c.cell, c.id, msgText(c.display_name)])));
}

export const verbs = { msg: msgVerb };

/** fmt "%v" of a []string: "[a b c]" ("[]" for nil). */
function list(v: readonly string[] | null | undefined): string {
  return '[' + (v ?? []).join(' ') + ']';
}


/**
 * msgText keeps a remote message on one printable line for the human
 * render (terminal escapes and embedded newlines never reach the
 * operator's terminal; --json still passes the raw text through).
 */
export function msgText(s: string | undefined): string {
  let b = '';
  for (const ch of s ?? '') {
    const r = ch.codePointAt(0)!;
    if (r === 0x0a || r === 0x0d) b += ' ';
    else if (r < 0x20 || r === 0x7f || (r >= 0x80 && r < 0xa0)) continue;
    else b += ch;
  }
  return b;
}

/** renderConversations: the conversation list. */
export function renderConversations(w: Writer, convs: readonly api.Conversation[] | null | undefined): void {
  const cs = convs ?? [];
  let b = `${cs.length} conversation(s)\n`;
  for (const c of cs) {
    const group = c.kind === 'group' ? ` name=${diagnosticString(msgText(c.name))}` : '';
    b += `  ${padRunes(c.id ?? '', 20)} ${padRunes(c.kind ?? '', 6)} last=${String(c.last_seq ?? 0)} unread=${String(c.unread ?? 0)} members=${list(c.members)}${group}\n`;
  }
  w.write(b);
}

/** renderMembers: one conversation's header, then one "<id>  <display name>" line per member; a group's creator is marked. */
export function renderMembers(w: Writer, c: api.Conversation): void {
  const title = c.kind === 'group' ? `group ${diagnosticString(msgText(c.name))}` : (c.kind ?? '');
  const members = c.members ?? [];
  const names = c.member_names ?? {};
  const nameOf = (id: string): string =>
    names instanceof Map ? (names.get(id) ?? '') : Object.hasOwn(names, id) ? ((names as Record<string, string>)[id] ?? '') : '';
  let b = `${c.id ?? ''} ${title}: ${members.length} member(s)\n`;
  for (const id of members) {
    const mark = (c.created_by ?? '') !== '' && id === c.created_by ? '  (creator)' : '';
    b += `  ${id}  ${msgText(nameOf(id))}${mark}\n`;
  }
  w.write(b);
}

/** renderMessages: "#<seq> <id> <sender>-><conversation>[ about=<wi>]: <text>" per message. */
export function renderMessages(w: Writer, msgs: readonly api.Message[] | null | undefined): void {
  let b = '';
  for (const m of msgs ?? []) {
    const anchor = (m.about_wi ?? '') !== '' ? ' about=' + m.about_wi : '';
    b += `#${String(m.seq ?? 0)} ${m.id ?? ''} ${m.sender_id ?? ''}->${m.conversation_id ?? ''}${anchor}: ${msgText(m.text)}\n`;
  }
  w.write(b);
}
