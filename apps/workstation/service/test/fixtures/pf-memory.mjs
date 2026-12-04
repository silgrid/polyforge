#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
appendFileSync(new URL('calls.jsonl', import.meta.url), JSON.stringify({
  argv, cwd: process.cwd(),
  leakedEnv: ['PF_PROFILE', 'PF_TASK_ID', 'PF_WI_ID', 'PF_STATION_PASSWORD', 'PF_API_KEY', 'NODE_OPTIONS']
    .filter(key => process.env[key] !== undefined),
}) + '\n');
const replies = JSON.parse(readFileSync(new URL('replies.json', import.meta.url), 'utf8'));
// A `<profile>:<verb>` reply overrides the shared `<verb>` one.
const reply = replies[`${argv[1]}:${argv[3]}`] ?? replies[argv[3]];
switch (reply?.kind) {
  case 'json':
    process.stdout.write(JSON.stringify(reply.body));
    break;
  case 'exit':
    process.stdout.write('{"items":[]}');
    process.stderr.write('fixture-secret upstream log');
    process.exitCode = 1;
    break;
  case 'bad-json':
    process.stdout.write('{ fixture-secret');
    break;
  case 'bad-utf8':
    process.stdout.write(Buffer.concat([Buffer.from('{"items":[],"hidden":"'), Buffer.from([0xff]), Buffer.from('"}')]));
    break;
  case 'large':
    process.stdout.write(JSON.stringify({ items: [], hidden: 'x'.repeat(8 * 1024 * 1024) }));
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
