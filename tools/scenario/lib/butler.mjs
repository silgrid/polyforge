import { execFile } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';

// Keep CLI identity and execution inside the isolated station namespace.
export async function command({ pf, root, env }, argv) {
  const [verb, sub, file = 'LANE.md'] = argv;
  if (verb === 'read') {
    const { validWorkItem } = await import('@polyforge/contract');
    if (!validWorkItem(sub) || argv.length > 3 || !['LANE.md', 'work-item.goal', 'work-item.md'].includes(file)) {
      throw Error('Expected a ticket id and a frozen document name');
    }
    const ticket = join(root, sub);
    const dir = file === 'LANE.md' ? join(ticket, 'lane') : ticket;
    const path = join(dir, file);
    // A symlink at any of these levels could expose a file outside the ticket.
    if (!lstatSync(ticket, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw Error('No such frozen document');
    }
    return readFileSync(path, 'utf8');
  }
  const allowed = verb === 'run' || (verb === 'agent' && sub === 'start') || (verb === 'msg' && sub === 'send') || (verb === 'file' && sub === 'show');
  if (!allowed || argv.some(a => typeof a !== 'string' || /(^|=)@/.test(a))) throw Error('Use literal pf arguments');
  const { stdout } = await promisify(execFile)(pf, ['--json', ...argv], { env, timeout: 90000 });
  return stdout;
}

export async function serve(path, options) {
  const server = createServer({ allowHalfOpen: true }, async stream => {
    stream.on('error', () => {});
    let text = '';
    try {
      for await (const chunk of stream.setEncoding('utf8')) text += chunk;
      stream.end(JSON.stringify({ text: await command(options, JSON.parse(text)) }));
    } catch (error) { stream.end(JSON.stringify({ error: error.stderr || error.message })); }
  }).listen(path);
  await once(server, 'listening');
  return server;
}

export default function butler(pi) {
  pi.registerTool({
    name: 'pf', label: 'pf', executionMode: 'sequential',
    description: 'Invoke pf with literal argv (omit pf and --json). Supports run, agent start, msg send (--about-wi ticket_id), file show. ' +
      'Use ["read", ticket_id, filename] for frozen LANE.md (default), work-item.goal or work-item.md. ' +
      'Use literal JSON for --heads, not @files.',
    parameters: { type: 'object', required: ['argv'], properties: { argv: { type: 'array', items: { type: 'string' } } } },
    async execute(_, { argv }) {
      const socket = connect(process.env.SC_CLI);
      socket.end(JSON.stringify(argv));
      let result = '';
      for await (const chunk of socket.setEncoding('utf8')) result += chunk;
      const { text, error } = JSON.parse(result);
      if (error) throw Error(error);
      if (argv[0] === 'read') {
        const row = { wi: argv[1], file: argv[2] ?? 'LANE.md' };
        appendFileSync(join(dirname(process.env.SC_CLI), 'frozen-reads.jsonl'), JSON.stringify(row) + '\n');
      }
      return { content: [{ type: 'text', text }], details: {} };
    },
  });
}
