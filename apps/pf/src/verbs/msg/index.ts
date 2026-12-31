import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decode, api, marshal } from '@polyforge/contract/host';
import { parseSendTarget, passedLine, progressWords, type LetterStanding } from '@polyforge/contract';
import { PfError, WrappedError } from '@polyforge/kernel';
import { parseCommandArgs, StringList, subFlags, type CliContext, type Verb } from '../../kernel/index.ts';
import { dispatchTool, textOf } from '../run/index.ts';

import { finish, finishRead, finishLine, printTable } from '../../render/index.ts';
import { msgAck, msgContacts, msgConversations, msgGroupAdd, msgGroupCreate, msgGroupDelete, msgGroupLeave, msgMembers, msgMessages, msgSend, msgShow, sendRoute } from '@polyforge/messaging';
import { socket } from '@polyforge/contract';
import { candidates } from '@polyforge/settings';
import { isButler, stationClient } from '@polyforge/execution';
import { localClient, withStationSession } from '../../transport/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import { stepAccessRefusal } from '../../kernel/stepctx.ts';
import type { Writer } from '../../kernel/flag.ts';
import { padRunes } from '../../render/index.ts';

const actions = 'send|list|members|group|inbox|ack|show|contacts|reply|pass|status|done|draft';

/** A letter may begin with an @mention. */
const letterOf = (value: string) => /\s/u.test(value) && !existsSync(value.slice(1)) ? value : textOf(value);

const msgVerb: Verb = {
  usage: 'pf msg send --to <address> --title <text> [--option <label>]... [--about-wi <wi>] [--project NAME]\n' +
    '       pf msg inbox [--since <id>] [--unread] [--project NAME] | pf msg ack --id <id> [--reply <text>] [--project NAME]\n' +
    '       pf msg send [--to <agent address> | --member <name> [--wi <id>] [--project <name>] [--workspace <path>]]\n' +
    '                   --text <text|@file> [--about-wi <wi>]\n' +
    '       pf msg reply <id> --text <text|@file> | pf msg status <id>\n' +
    '       pf msg pass <id> --to <session address> [--text <text|@file>]\n' +
    '       pf msg done <id> [--undo]\n' +
    '       pf msg inbox --agent [--since <id>] [--unread]\n' +
    '       pf msg draft <draft id> --text <text|@file>\n' +
    '       pf msg send (--to <user> | --conversation <id>) --text <text|@file> [--about-wi <wi>] [--reply-to <msg>]\n' +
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
        const to = f.string('to', '', 'recipient address: an agent address, butler, user:owner@localhost, or a user id');
        const member = f.string('member', '', 'local directory member name (exclusive with --to)');
        const wi = f.string('wi', '', 'with --member: only members of this work item');
        const workspace = f.string('workspace', '', 'with --member: only members in this workspace');
        const conv = f.string('conversation', '', 'conversation id you are a member of (a group\'s address)');
        const given = f.string('text', '', 'message text, or @file (at most 16 KB)');
        const about = f.string('about-wi', '', 'work item the message is about; with --to butler, the running ticket whose butler gets it (a step\'s letter always goes to its own ticket\'s butler)');
        const replyTo = f.string('reply-to', '', 'optional message id in the same conversation');
        const title = f.string('title', '', 'question for the owner');
        const project = f.string('project', '', 'mailbox project; with --member: only members of this project');
        const options = new StringList();
        f.var(options, 'option', 'answer label');
        const left = parseCommandArgs(f, rest);
        if (member.value.trim() === '' && (wi.value !== '' || workspace.value !== '')) {
          throw new Error('msg send: --wi、--workspace 只和 --member 一起用；要说明是哪张工单用 --about-wi');
        }
        const parsedTarget = to.value !== '' || member.value !== '' ? parseSendTarget({ to: to.value, member: member.value }) : undefined;
        if (parsedTarget && !parsedTarget.ok) throw new Error(`msg send: ${parsedTarget.message}`);
        if (member.value !== '' && conv.value !== '') throw new Error('msg send: --member and --conversation are exclusive');
        const inSession = (cli.env.PF_STATION_SESSION ?? '').trim() !== '' || isButler(cli.env);
        const text = letterOf(given.value);
        const route = sendRoute({ to: to.value, member: member.value, conversation: conv.value, inStep: Boolean(cli.step), inSession });
        if (route.via === 'refused' && route.why === 'step') throw stepAccessRefusal('msg', cli.env);
        if (to.value !== '' && conv.value !== '') throw new Error('msg send: --to and --conversation are exclusive');
        if (route.via === 'refused' && route.why === 'conversation') {
          throw new PfError('AUTH-403', '聊天由人发，会话里不能在单聊和群里说话。写给某个人的 AI 用 --to <用户>，由他的联络员转给对的会话。');
        }
        if (route.via === 'person') {
          if (left.length !== 0 || replyTo.value || title.value || options.items.length || text === '') {
            throw new Error('msg send: team send expects --text and one user target');
          }
          if (project.value !== '') cli.bindProject(project.value);
          const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgSend, { body: {
            to: `user:${route.user}@aihub`, text, ...(project.value !== '' && { project: project.value }),
            ...(about.value !== '' && { ref: { wi: about.value } }),
          } });
          finishRead(cli, raw, JSON.parse, (m: { id: string; state: string }) =>
            cli.stdout.write(`sent ${m.id} to ${route.user} (${m.state})\n`));
          return;
        }
        if (route.via === 'refused') {
          throw new Error('msg send: user:<uid>@aihub is only available to an active interactive session');
        }
        if (route.via === 'local') {
          if (left.length !== 0 || replyTo.value || title.value || options.items.length || text === '') {
            throw new Error('msg send: local send expects --text and one local target');
          }
          const raw = await localClient(cli)(socket.msgLocalSend, { body: {
            ...(to.value !== '' && { to: to.value }), ...(member.value !== '' && { member: member.value }),
            ...(wi.value !== '' && { wi: wi.value }), ...(project.value !== '' && { project: project.value }),
            ...(workspace.value !== '' && { workspace: workspace.value }), text,
            ...(about.value !== '' && { aboutWi: about.value }),
          } });
          return finishRead(cli, raw, JSON.parse, (r: { id: string; to: string; state: string }) =>
            cli.stdout.write(`sent ${r.id} to ${r.to} (${r.state})\n`));
        }
        if (route.via === 'mailbox') {
          if (left.length || replyTo.value || !(text || title.value)) throw new Error('msg send: expected a message or question');
          cli.bindProject(project.value);
          cli.bindRef(about.value);
          const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgSend, { body: {
            to: to.value, text: [title.value, text].filter(Boolean).join('\n'), project: project.value || undefined,
            ref: about.value ? { wi: about.value } : undefined,
            options: options.items.length ? options.items.map((label, i) => ({ id: String(i + 1), label })) : undefined,
          } });
          return finishRead(cli, raw, JSON.parse, m => cli.stdout.write(`sent ${m.id} to ${m.to ?? to.value}\n`));
        }
        if (title.value || project.value || options.items.length) throw new Error('msg send: mailbox options need an address');
        if (left.length !== 0 || (to.value === '' && conv.value === '') || text === '') throw new Error('msg send: --to (or --conversation) and --text are required');
        const raw = await msgSend(await cli.opContext(), { to: to.value, conversation_id: conv.value, text, about_wi: about.value, reply_to: replyTo.value });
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
        const after = f.int('after', 0, 'only messages with seq above this cursor');
        const before = f.int('before', 0, 'only messages with seq below this cursor (backward page)');
        const limit = f.int('limit', 0, 'page size (default 50, max 200)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 0) throw new Error('msg list: no positional arguments');
        if (conv.value !== '') {
          const raw = await msgMessages(await cli.opContext(), { conversation: conv.value, after: after.value, before: before.value, limit: limit.value });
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
        const agent = f.bool('agent', false, 'read the local mailbox');
        if (parseCommandArgs(f, rest).length) throw new Error('msg inbox: no positional arguments');
        cli.bindProject(project.value);
        const query = new URLSearchParams();
        if (project.value) query.set('project', project.value);
        if (since.value) query.set('since', since.value);
        if (unread.value) query.set('unread', 'true');
        const raw = agent.value ? await localClient(cli)(socket.msgLocalInbox, { query })
          : await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgInbox, { query });
        finishRead(cli, raw, JSON.parse, (list: { id: string; from: string; to: string; status?: string; text: string }[]) => {
          for (const m of list) cli.stdout.write(`${m.id}  ${m.from} -> ${m.to}  [${m.status ?? 'pending'}]  ${msgText(m.text)}\n`);
        });
        return;
      }
      case 'reply': {
        const f = subFlags(cli, 'msg reply');
        const text = f.string('text', '', 'reply text, or @file');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1 || text.value === '') throw new Error('msg reply: expected <id> and --text');
        const raw = await localClient(cli)(socket.msgLocalReply, { body: { id: left[0]!, text: letterOf(text.value) } });
        finishRead(cli, raw, JSON.parse, (r: { id: string; to: string; state: string }) =>
          cli.stdout.write(`sent ${r.id} to ${r.to} (${r.state})\n`));
        return;
      }
      case 'pass': {
        const f = subFlags(cli, 'msg pass');
        const to = f.string('to', '', 'the session of this host that takes the letter');
        const text = f.string('text', '', 'a word to it, or @file');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1 || to.value === '') throw new Error('msg pass: expected <id> and --to');
        const raw = await (await localClient(cli))(socket.msgLocalSend, { body: { pass: left[0]!, to: to.value, ...(text.value !== '' && { text: letterOf(text.value) }) } });
        return finishRead(cli, raw, JSON.parse, (r: { to: string }) => cli.stdout.write(passedLine(left[0]!, r.to)));
      }
      case 'draft': {
        const f = subFlags(cli, 'msg draft');
        const text = f.string('text', '', 'the reply, as the owner may send it, or @file');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1 || text.value === '') throw new Error('msg draft: expected <draft id> and --text');
        const raw = await localClient(cli)(socket.msgLocalDraft, { body: { id: left[0]!, text: letterOf(text.value) } });
        return finishLine(cli, raw, `drafted ${left[0]!}; the owner sends it\n`);
      }
      case 'status': {
        if (rest.length !== 1) throw new Error('msg status: expected exactly one message id');
        const raw = await localClient(cli)(socket.msgLocalStatus, { query: new URLSearchParams({ id: rest[0]! }) });
        finishRead(cli, raw, JSON.parse, (s: { id: string; state: string; reason?: string; from: string; to: string; read: boolean } & LetterStanding) =>
          cli.stdout.write([`${s.id}  ${s.state}${s.reason ? ` (${s.reason})` : ''}  ${s.from} -> ${s.to}  ${s.read ? 'read' : 'unread'}`, ...standingLines(s)]
            .map(line => `${line}\n`).join('')));
        return;
      }
      case 'done': {
        const f = subFlags(cli, 'msg done');
        const undo = f.bool('undo', false, 'take the mark back');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1) throw new Error('msg done: expected exactly one message id');
        const raw = await localClient(cli)(socket.msgLocalDone, { body: { id: left[0]!, done: !undo.value } });
        return finishLine(cli, raw, undo.value ? `${left[0]!} is open again\n` : `${left[0]!} is done\n`);
      }
      case 'ack': {
        const f = subFlags(cli, 'msg ack');
        if (rest.some(arg => /^--?id(?:=|$)/.test(arg))) {
          const id = f.string('id', '', 'mailbox message id');
          const project = f.string('project', '', 'mailbox project');
          const reply = f.string('reply', '', 'answer');
          const left = parseCommandArgs(f, rest);
          if (!id.value || left.length) throw new Error('msg ack: expected --id for mailbox');
          cli.bindProject(project.value);
          const raw = await stationClient(withStationSession(await cli.engine(), cli.env))(socket.msgAck, { body: { id: id.value, reply: reply.value || undefined, project: project.value || undefined } });
          return finishLine(cli, raw, `acknowledged ${id.value}\n`);
        }
        const seq = f.int('seq', 0, 'sequence to acknowledge (without it: the newest message)');
        const left = parseCommandArgs(f, rest);
        if (left.length !== 1) throw new Error('msg ack: expected exactly one conversation id');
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
        throw new Error(`msg: unknown action (expected ${actions})`);
    }
  },
};

function standingLines({ progress, answer }: LetterStanding): string[] {
  if (answer === 'answered') return ['对方已经回了'];
  if (answer === 'unreachable') return ['连不上 AIHub，暂时看不到对方的进展'];
  const words = [answer === 'stopped' && '停下了，没回信', progress && progressWords(progress, Date.now()), progress?.tools && `用了 ${progress.tools} 次工具`].filter(Boolean);
  return [...(words.length ? [words.join(' · ')] : []), ...(progress?.said ? [`最新一句：「${progress.said}」`] : [])];
}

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
  const raw = Buffer.from(JSON.stringify(doc));
  finish(cli, raw, () => printTable(cli.stdout, ['CELL', 'ID', 'NAME'], doc.contacts.map((c) => [c.cell, c.id, msgText(c.display_name)])));
}

type DirectoryRow = { address: string; role: string; member?: string; title?: string; workspace: string; state: string; scope: { cell?: string; wi?: string } };
type ListedRow = Omit<DirectoryRow, 'workspace' | 'state'> & {
  autoName?: string; workspace?: string; state?: string; own: boolean; owner?: string; host?: string; lastActiveAt?: string;
};
type Listing = { agents: ListedRow[]; aihubs?: string[]; more?: string[]; missing?: { profile: string; reason: string }[] };

async function startAgent(cli: CliContext, args: readonly string[]): Promise<void> {
  const f = subFlags(cli, 'agent start');
  const agent = f.string('agent', '', 'the agent, by name or id');
  const text = f.string('text', '', 'the task, or @file');
  const project = f.string('project', '', "the project of this workspace it works on; instead of this session's own");
  const harness = f.string('harness', '', "instead of the agent's own; with no --agent: an ordinary session");
  const model = f.string('model', '', "instead of the agent's own");
  const effort = f.string('effort', '', "instead of the agent's own");
  const aboutWi = f.string('about-wi', '', 'work item this task is for (needed when this session holds several tickets)');
  if (parseCommandArgs(f, args).length) throw new Error('agent start: no positional arguments');
  const chosen = Object.entries({ agent, project, harness, model, effort, aboutWi }).filter(([, flag]) => flag.value !== '').map(([key, flag]) => [key, flag.value]);
  const raw = await localClient(cli)(socket.agentOpen, { body: { ...Object.fromEntries(chosen), text: textOf(text.value) } });
  finishRead(cli, raw, JSON.parse, (r: { address: string; name?: string; harness: string }) =>
    cli.stdout.write(`started ${r.name ?? '普通会话'} (${r.harness}) ${r.address}\n` +
      `它做完会自己来信，叫醒这个会话：不用等，也不用查。追问：pf msg send --to ${r.address} --text "…"  叫停：pf agent stop ${r.address}\n`));
}

async function stopAgent(cli: CliContext, args: readonly string[]): Promise<void> {
  const [session, ...more] = parseCommandArgs(subFlags(cli, 'agent stop'), args);
  if (!session || more.length) throw new Error('agent stop: expected one address or name');
  const raw = await localClient(cli)(socket.agentStop, { body: { session } });
  finishRead(cli, raw, JSON.parse, (r: { address: string; name: string; stopped: boolean; text: string; waiting?: number }) =>
    cli.stdout.write(`${r.stopped ? '停下了' : '本来就没在跑'}：${r.name} ${r.address}。会话还在，写信就接着用。\n${
      r.waiting ? `还有 ${r.waiting} 封信没送，等下次接着做时一起送。\n` : ''}${
      r.text && `${r.stopped ? '停下前' : '最后'}写到：\n\n${r.text}\n`}`));
}

async function draftAgent(cli: CliContext, args: readonly string[]): Promise<void> {
  const [dir, ...more] = parseCommandArgs(subFlags(cli, 'agent draft'), args);
  if (!dir || more.length) throw new Error('agent draft: expected one directory, with prompt.md and agent.json');
  const file = (name: string) => readFileSync(resolve(cli.cwd, dir, name), 'utf8');
  const raw = await localClient(cli)(socket.agentDraft, { body: { prompt: file('prompt.md'), agent: file('agent.json') } });
  finishRead(cli, raw, JSON.parse, ({ name }: { name: string }) =>
    cli.stdout.write(`草稿已放好：${name}。请用户打开左侧栏的「智能体」，在「没保存的」里点「继续编辑」，看过再点「保存」。\n`));
}

const agentVerb: Verb = {
  usage: 'pf agent start (--agent <name> [--project <name>] [--harness H] | --harness H) --text <task|@file> [--model M] [--effort E] [--about-wi <wi>]\n' +
    '       pf agent stop <address|name>\n' +
    '       pf agent start --role step <wi> <step> [--harness H --model M [--effort E]] [--resume] [--context TEXT|@file]\n' +
    '       pf agent draft <directory>\n' +
    '       pf agent templates\n' +
    '       pf agent self\n' +
    '       pf agent list [--role <session|step|butler>] [--name <name>] [--workspace <path>]\n' +
    '                      [--project <name>] [--cell <name>] [--wi <id>] [--harness <name>] [--model <model>] [--state <state>] [--all]\n' +
    '       pf agent show (--to <address> | --member <name> [--wi <id>] [--project <name>] [--workspace <path>])',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('agent: expected start|stop|draft|templates|self|list|show');
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'start':
        if (rest.some(arg => arg === '--role' || arg.startsWith('--role='))) return dispatchTool(cli, ['agent', 'start', ...rest]);
        return startAgent(cli, rest);
      case 'stop': return stopAgent(cli, rest);
      case 'draft': return draftAgent(cli, rest);
      case 'templates': {
        if (rest.length !== 0) throw new Error('agent templates: takes no arguments');
        const raw = await localClient(cli)(socket.agentTemplates);
        return finishRead(cli, raw, JSON.parse, ({ agents, harnesses }: { agents: { id: string; name: string; note: string }[]; harnesses: string[] }) => {
          for (const { id, name, note } of agents) cli.stdout.write(`${name}  ${note || '-'}  ${id}\n`);
          cli.stdout.write(`Harness：${harnesses.join('、')}\n`);
        });
      }
      case 'self': {
        if (rest.length !== 0) throw new Error('agent self: no positional arguments');
        const raw = await localClient(cli)(socket.agentSelf);
        const bound = cli.json || cli.step || cli.task || isButler(cli.env) ? [] : candidates(await cli.hostIndex(), cli.cwd);
        finishRead(cli, raw, JSON.parse, (s: { kind: string; role: string; address: string }) => {
          cli.stdout.write(`${s.kind} ${s.role} ${s.address}\n`);
          for (const { profile, projects } of bound) cli.stdout.write(`AIHub ${profile}: ${projects.join(', ')}\n`);
        });
        return;
      }
      case 'list': {
        const f = subFlags(cli, 'agent list');
        const keys = ['role', 'name', 'workspace', 'project', 'cell', 'wi', 'harness', 'model', 'state'] as const;
        const flags = Object.fromEntries(keys.map(key => [key, f.string(key, '', `filter by ${key}`)])) as Record<typeof keys[number], ReturnType<typeof f.string>>;
        const all = f.bool('all', false, 'include archived sessions');
        if (parseCommandArgs(f, rest).length) throw new Error('agent list: no positional arguments');
        const query = new URLSearchParams();
        for (const key of keys) if (flags[key].value !== '') query.set(key, flags[key].value);
        if (all.value) query.set('all', 'true');
        const raw = await localClient(cli)(socket.agentList, { query });
        finishRead(cli, raw, JSON.parse, ({ agents, aihubs, more, missing }: Listing) => {
          for (const row of agents) {
            const name = row.autoName ? `「${Array.from(row.autoName).slice(0, 40).join('')}」` : row.title;
            cli.stdout.write([row.scope.wi, row.role, row.address, row.member, msgText(name), row.workspace, row.state,
              row.own ? '我' : msgText(row.owner), row.host ? msgText(row.host) : '本机', row.lastActiveAt,
              ...aihubs ? [row.scope.cell] : []].map(value => value || '-').join('  ') + '\n');
          }
          for (const profile of more ?? []) cli.stdout.write(`AIHub「${profile}」上还有更多没列出：用 --name、--project 或 --wi 缩小范围。\n`);
          for (const { reason } of missing ?? []) cli.stdout.write(`别的主机上的没有列全：${reason}。\n`);
        });
        return;
      }
      case 'show': {
        const f = subFlags(cli, 'agent show');
        const flags = {
          to: f.string('to', '', 'agent address'),
          member: f.string('member', '', 'member name'),
          wi: f.string('wi', '', 'with --member: only members of this work item'),
          project: f.string('project', '', 'with --member: only members of this project'),
          workspace: f.string('workspace', '', 'with --member: only members in this workspace'),
        };
        if (parseCommandArgs(f, rest).length) throw new Error('agent show: no positional arguments');
        const parsed = parseSendTarget({ to: flags.to.value, member: flags.member.value });
        if (!parsed.ok) throw new Error(`agent show: ${parsed.message}`);
        const query = new URLSearchParams();
        for (const [key, flag] of Object.entries(flags)) if (flag.value !== '') query.set(key, flag.value);
        const raw = await localClient(cli)(socket.agentShow, { query });
        const res = JSON.parse(raw.toString()) as { kind: string; member?: DirectoryRow; candidates?: { address: string }[]; reason?: string };
        finish(cli, raw, () => {
          if (res.member) cli.stdout.write(`${res.member.scope.wi ?? '-'}  ${res.member.role}  ${res.member.address}  ${res.member.workspace}  ${res.member.state}\n`);
        });
        if (res.kind === 'ambiguous') throw new Error(`agent show: ambiguous (${(res.candidates ?? []).map(c => c.address).join(', ')})`);
        if (res.kind !== 'unique') throw new Error(`agent show: unavailable (${res.reason ?? 'unknown'})`);
        return;
      }
      default:
        throw new Error('agent: unknown action (expected start|stop|draft|templates|self|list|show)');
    }
  },
};

export const verbs = { msg: msgVerb, agent: agentVerb };

function list(v: readonly string[] | null | undefined): string {
  return '[' + (v ?? []).join(' ') + ']';
}


/** Terminal escapes and newlines in a message must not reach the operator's terminal. */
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

export function renderConversations(w: Writer, convs: readonly api.Conversation[] | null | undefined): void {
  const cs = convs ?? [];
  let b = `${cs.length} conversation(s)\n`;
  for (const c of cs) {
    const group = c.kind === 'group' ? ` name=${diagnosticString(msgText(c.name))}` : '';
    b += `  ${padRunes(c.id ?? '', 20)} ${padRunes(c.kind ?? '', 6)} last=${String(c.last_seq ?? 0)} unread=${String(c.unread ?? 0)} members=${list(c.members)}${group}\n`;
  }
  w.write(b);
}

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

export function renderMessages(w: Writer, msgs: readonly api.Message[] | null | undefined): void {
  let b = '';
  for (const m of msgs ?? []) {
    const anchor = (m.about_wi ?? '') !== '' ? ' about=' + m.about_wi : '';
    b += `#${String(m.seq ?? 0)} ${m.id ?? ''} ${m.sender_id ?? ''}->${m.conversation_id ?? ''}${anchor}: ${msgText(m.text)}\n`;
  }
  w.write(b);
}
