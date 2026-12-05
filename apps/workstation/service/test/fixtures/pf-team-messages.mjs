#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
appendFileSync(new URL('calls.jsonl', import.meta.url), JSON.stringify({
  argv, cwd: process.cwd(),
  leakedEnv: ['PF_PROFILE', 'PF_USER_ID', 'PF_STATION_PASSWORD', 'PF_API_KEY', 'PF_WI_ID', 'NODE_OPTIONS']
    .filter(key => process.env[key] !== undefined),
}) + '\n');
const [flag, profile, mode, command, action, ...rest] = argv;
if (flag !== '--profile' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(profile) || mode !== '--json') process.exit(3);
const replies = JSON.parse(readFileSync(new URL('replies.json', import.meta.url), 'utf8'));
// The verb names the reply: whoami, config, contacts, list, ack, send, send-group, group-create, group-delete,
// project:<name>, preview:<conversation>, history:<conversation>.
let verb = action;
if (command === 'whoami') verb = 'whoami';
else if (command === 'config') verb = 'config';
else if (command === 'projects') verb = `project:${rest[0]}`;
else if (action === 'list' && rest[0] === '--conversation') verb = `${rest.at(-1) === '1' ? 'preview' : 'history'}:${rest[1]}`;
else if (action === 'group') verb = `group-${rest[0]}`;
else if (action === 'send' && rest[0] === '--conversation') verb = 'send-group';
// The most specific reply wins: `<profile>/<verb>`, `<verb>`, `<profile>/<verb kind>`, `<verb kind>`.
const kind = verb.split(':')[0];
const reply = replies[`${profile}/${verb}`] ?? replies[verb] ?? replies[`${profile}/${kind}`] ?? replies[kind];
switch (reply?.kind) {
  case 'json':
    process.stdout.write(JSON.stringify(reply.body));
    break;
  case 'exit':
    process.stdout.write(JSON.stringify(reply.body));
    process.stderr.write('fixture-secret upstream log');
    process.exitCode = 1;
    break;
  case 'refuse':
    // pf --json: the typed envelope is the last stderr line.
    process.stderr.write(`${JSON.stringify({ code: reply.code, detail: reply.detail })}\n`);
    process.exitCode = 1;
    break;
  case 'stderr':
    process.stderr.write(reply.text);
    process.exitCode = reply.exit ?? 1;
    break;
  case 'bad-json':
    process.stdout.write('{fixture-secret');
    break;
  case 'bad-utf8':
    process.stdout.write(Buffer.concat([Buffer.from('{"data":"'), Buffer.from([0xff]), Buffer.from('"}')]));
    break;
  case 'large':
    process.stderr.write('x'.repeat(5 * 1024 * 1024));
    break;
  case 'timeout':
    setInterval(() => {}, 1000);
    break;
  case 'wait': {
    const release = new URL(reply.release, import.meta.url);
    const timer = setInterval(() => {
      if (!existsSync(release)) return;
      clearInterval(timer);
      process.stdout.write(JSON.stringify(reply.body));
    }, 10);
    break;
  }
  default:
    process.exitCode = 2;
}
