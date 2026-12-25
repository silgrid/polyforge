// AIHub's side of agent mail as its contract words it (internal/common/api/agent_mail.go), in memory: the directory, the
// rounds with their two sides, the machine inbox and its receipts. Its refusals carry the codes and texts of
// internal/aihub/core/agent_mail.go.
import { randomUUID } from 'node:crypto';
import type { api } from '@polyforge/contract/host';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { GoRawJSON } from '@polyforge/kernel';
import type { HubLine } from '../src/post-office.ts';

type Side = { user: string; agent?: string };
type Round = { id: string; from: Side; to: Side; done?: number };
type Letter = api.Message & { conversation: Round; undelivered?: string; bounced?: boolean };
type Agent = api.AgentRow & { machine: string; closed: boolean };

export class FakeAihub {
  /** machine → its person */
  readonly machines = new Map<string, string>();
  readonly projects = new Map<string, string[]>();
  readonly tickets = new Map<string, { project: string; machine?: string }>();
  readonly agents = new Map<string, Agent>();
  readonly letters: Letter[] = [];
  readonly reports: { machine: string; rows: api.AgentRow[] }[] = [];
  readonly posts: api.AgentLetter[] = [];
  readonly receipts: api.MailReceipt[] = [];
  offline = false;
  /** Takes the next letter but loses the answer. */
  loseAnswer = false;
  /** Takes the next receipts but loses the answer. */
  loseReceipt = false;
  refuse?: (letter: api.AgentLetter) => AihubError | undefined;
  refuseReport?: AihubError;
  /** Knows no machine: every signed call is refused until a heartbeat registers it again. */
  unknown = false;
  /** Predates agents' letters: their routes are not there. */
  old = false;

  #route() {
    if (this.old) throw new AihubError('HTTP-404', 'HTTP 404: 404 page not found');
  }
  #signed(machine: string) {
    this.#reach();
    if (this.unknown) throw new AihubError('AUTH-401', `machine ${machine} is not registered`);
  }
  #reach() { if (this.offline) throw new AihubTransportError('connect ECONNREFUSED'); }
  #machineOf(agent: string | undefined): string | undefined {
    if (!agent) return undefined;
    const id = agent.slice(agent.indexOf(':') + 1);
    if (agent.startsWith('butler:')) return this.tickets.get(id)?.machine;
    const row = this.agents.get(id);
    return row && !row.closed ? row.machine : undefined;
  }
  /** The person a round is opened to; a closed session still has one, who gives the letter out. */
  #receiver(agent: string): string {
    const id = agent.slice(agent.indexOf(':') + 1);
    if (agent.startsWith('agent:')) {
      const row = this.agents.get(id);
      if (!row) throw new AihubError('CORE-404', `agent ${agent}`);
      return this.machines.get(row.machine)!;
    }
    const ticket = this.tickets.get(id);
    if (!ticket) throw new AihubError('CORE-404', `work item ${id}`);
    if (!ticket.machine) {
      throw new AihubError('CORE-409', `the ticket of ${agent} is not running, so no butler takes the letter`, new GoRawJSON('{"reason":"TICKET_NOT_RUNNING"}'));
    }
    return this.machines.get(ticket.machine)!;
  }
  #share(a: string, b: string) { return [...this.projects.values()].some(members => members.includes(a) && members.includes(b)); }

  #send(machine: string, req: api.AgentLetter): api.Message {
    this.#signed(machine);
    this.posts.push(req);
    const known = this.letters.find(row => row.id === req.id);
    if (known) {
      if (known.from_agent !== req.from_agent) throw new AihubError('CORE-409', 'message id in use');
      return known;
    }
    const refused = this.refuse?.(req);
    if (refused) throw refused;
    const user = this.machines.get(machine)!;
    // A session that closed since may still have letters waiting on its host.
    const registered = req.from_agent.startsWith('agent:') ? this.agents.get(req.from_agent.slice('agent:'.length))?.machine : this.#machineOf(req.from_agent);
    if (registered !== machine) throw new AihubError('AUTH-403', `${req.from_agent} is not registered on machine ${machine}`);
    let round: Round, start = true;
    if (req.reply_to) {
      const parent = this.letters.find(row => row.id === req.reply_to);
      if (!parent) throw new AihubError('CORE-404', 'message not found');
      round = parent.conversation;
      if (round.from.user !== user && round.to.user !== user) throw new AihubError('AUTH-403', 'not your round');
      // Between two sides of one person: the side the agent wrote for last, else the one opposite the letter it answers.
      const last = this.letters.findLast(row => row.conversation === round && row.from_agent === req.from_agent);
      start = round.from.user !== round.to.user ? round.from.user === user : last ? last.from_start === true : !parent.from_start;
      const side = start ? round.from : round.to;
      // A session that closed since it wrote replaces no open one.
      if (side.agent !== req.from_agent && (this.#machineOf(req.from_agent) || !this.#machineOf(side.agent))) {
        for (const row of this.letters) {
          if (row.conversation === round && row.from_start !== start && row.seq <= parent.seq) row.delivered_at ??= 'taken';
        }
        side.agent = req.from_agent;
      }
    } else {
      let to: Side;
      if (req.to_agent) {
        to = { user: this.#receiver(req.to_agent), agent: req.to_agent };
      } else to = { user: req.to_user! };
      if (!this.#share(user, to.user)) throw new AihubError('AUTH-403', `you and ${to.user} share no project`);
      round = { id: `conv_${randomUUID().replaceAll('-', '')}`, from: { user, agent: req.from_agent }, to };
    }
    const row: Letter = { id: req.id, seq: this.letters.length + 1, conversation_id: round.id, sender_id: user, text: req.text,
      created_at: new Date().toISOString(), from_agent: req.from_agent, from_start: start, ...(req.reply_to && { reply_to: req.reply_to }), conversation: round };
    this.letters.push(row);
    if (this.loseAnswer) { this.loseAnswer = false; throw new AihubTransportError('read ECONNRESET'); }
    return row;
  }

  #message({ conversation: _round, undelivered, bounced: _bounced, ...message }: Letter): api.Message {
    const name = this.agents.get(message.from_agent!.slice('agent:'.length))?.name;
    return { ...message, sender_name: `名字-${message.sender_id}`, ...(name && { from_agent_name: name }), ...(undelivered && { undelivered_at: undelivered }) };
  }
  /** A round as `user` sees it, if it is theirs. */
  #round(round: Round, user: string): api.AgentConversation[] {
    if (round.from.user !== user && round.to.user !== user) return [];
    const rows = this.letters.filter(row => row.conversation === round), last = rows.at(-1)!;
    const party = ({ user: person, agent }: Side): api.AgentParty => {
      const row = agent?.startsWith('agent:') ? this.agents.get(agent.slice('agent:'.length)) : undefined, machine = row?.machine ?? this.#machineOf(agent);
      return { user_id: person, user_name: `名字-${person}`, ...(agent && { agent }), ...(row?.name && { agent_name: row.name }),
        ...(machine && { machine_id: machine, machine_name: machine.replace(/^m-/, '') }), ...(agent && !this.#machineOf(agent) && { closed: true }) };
    };
    const reader = last.from_start ? round.to : round.from;
    const state = round.done === rows.length ? 'done' : reader.user === user && !this.#machineOf(reader.agent) && (last.from_start || !last.delivered_at) ? 'pending'
      : last.undelivered ? 'undelivered' : !last.from_start ? 'answered' : round.from.user === user ? 'waiting' : 'working';
    return [{ id: round.id, title: rows[0]!.text.split('\n', 1)[0]!, from: party(round.from), to: party(round.to), state, created_at: rows[0]!.created_at,
      last_id: last.id, last_seq: last.seq, last_at: last.created_at }];
  }
  #mail(row: Letter): api.AgentMail {
    const { from, to } = row.conversation, sender = this.agents.get(row.from_agent!.slice('agent:'.length));
    return { id: row.id, seq: Number(row.seq), conversation_id: row.conversation_id, to_agent: (row.from_start ? to : from).agent ?? '',
      from_agent: row.from_agent!, ...(sender?.name && { from_agent_name: sender.name }), sender_id: row.sender_id, sender_name: `名字-${row.sender_id}`,
      from_machine_name: (sender?.machine ?? '').replace(/^m-/, ''), ...(row.reply_to && { reply_to: row.reply_to }), text: row.text,
      created_at: row.created_at, ...(row.undelivered && { undelivered_at: row.undelivered }) };
  }
  /** What a machine's long poll brings now. */
  inbox(machine: string): api.MachineInbox {
    this.#reach();
    const waiting = this.letters.filter(row => !row.delivered_at && !row.undelivered &&
      this.#machineOf((row.from_start ? row.conversation.to : row.conversation.from).agent) === machine);
    const back = this.letters.filter(row => row.undelivered && !row.bounced && this.#machineOf(row.from_agent) === machine);
    return { queries: [], messages: waiting.slice(0, 50).map(row => this.#mail(row)), undelivered: back.slice(0, 50).map(row => this.#mail(row)) };
  }
  #received(receipts: api.MailReceipt[]) {
    this.#reach();
    for (const { id, outcome, agent } of receipts) {
      this.receipts.push({ id, outcome, agent });
      const row = this.letters.find(letter => letter.id === id)!, reader = row.from_start ? row.conversation.to : row.conversation.from;
      if (outcome === 'stored' && reader.agent === agent && this.#machineOf(agent)) row.delivered_at = 'now';
      if (outcome === 'agent_gone') {
        this.agents.get(agent.slice('agent:'.length))!.closed = true;
        if (reader.agent === agent) row.delivered_at = undefined;
      }
      if (outcome === 'sender_told') row.bounced = true;
    }
    if (this.loseReceipt) { this.loseReceipt = false; throw new AihubTransportError('read ECONNRESET'); }
  }

  line(machine: string, version: () => number | null = () => 2, builtin = false): HubLine {
    return {
      version, builtin, machine, user: () => this.machines.get(machine)!,
      client: {
        reportAgents: async ({ agents }) => {
          this.#signed(machine);
          if (this.refuseReport) throw this.refuseReport;
          const rows = agents ?? [];
          this.reports.push({ machine, rows });
          for (const row of this.agents.values()) if (row.machine === machine) row.closed = !rows.some(({ id }) => id === row.id);
          for (const row of rows) this.agents.set(row.id, { ...row, machine, closed: false });
          return { refused: [] };
        },
        sendAgentLetter: async req => this.#send(machine, req),
        reportMail: async receipts => this.#received(receipts),
        getMessage: async id => {
          this.#reach();
          const row = this.letters.find(letter => letter.id === id);
          if (!row) throw new AihubError('CORE-404', 'message not found');
          return Buffer.from(JSON.stringify(this.#message(row)));
        },
        projectContacts: async project => {
          this.#reach();
          return (this.projects.get(project) ?? []).filter(user => user !== this.machines.get(machine)).map(id => ({ id, display_name: id }));
        },
        listMessages: async (conversation, after, _before, limit) => {
          this.#reach();
          const messages = this.letters.filter(row => row.conversation_id === conversation && row.seq > Number(after)).slice(0, Number(limit)).map(row => this.#message(row));
          return Buffer.from(JSON.stringify({ messages, last_seq: messages.at(-1)?.seq ?? 0 }));
        },
        agentConversations: async params => {
          this.#reach();
          this.#route();
          const all = [...new Set(this.letters.map(row => row.conversation))].flatMap(round => this.#round(round, this.machines.get(machine)!))
            .sort((a, b) => Number(b.last_seq) - Number(a.last_seq));
          const kind = ({ state }: api.AgentConversation) => state === 'pending' || state === 'done' ? state : 'open';
          const count = (state: string) => all.filter(row => kind(row) === state).length;
          const left = all.filter(row => (!params?.state || kind(row) === params.state) && (!params?.before || row.last_seq < Number(params.before)));
          const conversations = left.slice(0, Number(params?.limit ?? 50));
          return { conversations, ...(left.length > conversations.length && { next_before: conversations.at(-1)!.last_seq }),
            pending: count('pending'), open: count('open'), done: count('done') };
        },
        listAgents: async params => {
          this.#reach();
          this.#route();
          const rows = [...this.agents.values()].filter(row => !row.closed && row.machine !== params?.not_machine &&
            (!params?.q || row.name?.includes(params.q)) && (!params?.project || row.projects?.includes(params.project)));
          return { agents: rows.map(({ id, name, projects, machine: on, last_active_at }) => ({ address: `agent:${id}`, ...(name && { name }), projects,
            user_id: this.machines.get(on)!, user_name: `名字-${this.machines.get(on)}`, machine_id: on, machine_name: on.replace(/^m-/, ''), last_active_at })) };
        },
        getWorkItem: async wi => {
          this.#reach();
          if (!this.tickets.has(wi)) throw new AihubError('CORE-404', 'work item not found');
          return { id: wi } as api.WorkItem;
        },
        setRoundDone: async (id, done, agent) => {
          this.#reach();
          const round = this.letters.find(row => row.conversation_id === id)?.conversation;
          if (!round) throw new AihubError('CORE-404', 'conversation not found');
          if (agent && round.from.agent !== agent) throw new AihubError('AUTH-403', `only the agent acting for the side that started conversation ${id} marks it, not ${agent}`);
          round.done = done ? this.letters.filter(row => row.conversation === round).length : undefined;
        },
      },
    };
  }
}
