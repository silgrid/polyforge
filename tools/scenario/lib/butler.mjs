import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';

// Keep CLI identity and execution inside the isolated station namespace.
export async function command({ pf, root, env }, argv) {
  const [verb, sub] = argv;
  if (verb === 'read' && argv.length === 2 && /^[\w-]+$/.test(sub)) {
    return readFileSync(join(root, sub, 'lane/LANE.md'), 'utf8');
  }
  const allowed = verb === 'run' || (verb === 'msg' && sub === 'send') || (verb === 'file' && sub === 'show');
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
    description: 'Invoke pf with literal argv (omit pf). Supports run, msg send (--about-wi ticket_id), file show; use ["read", ticket_id] for frozen LANE.md.',
    parameters: { type: 'object', required: ['argv'], properties: { argv: { type: 'array', items: { type: 'string' } } } },
    async execute(_, { argv }) {
      const socket = connect(process.env.SC_CLI);
      socket.end(JSON.stringify(argv));
      let result = '';
      for await (const chunk of socket.setEncoding('utf8')) result += chunk;
      const { text, error } = JSON.parse(result);
      if (error) throw Error(error);
      return { content: [{ type: 'text', text }], details: {} };
    },
  });
}
