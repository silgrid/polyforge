import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AUTOMATION_RUN_ENV } from '@polyforge/contract';

export async function waitFor(check: () => boolean, timeoutMs = 15_000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(stepMs);
  }
  throw new Error('Timed out waiting for condition');
}

export function makeFakePf(dir: string): void {
  writeFileSync(join(dir, 'pf'), `#!/usr/bin/env node
import { createConnection } from 'node:net';
const args = process.argv.slice(2);
if (args[0] !== 'event' || args[1] !== 'send') process.exit(2);
let topic, id, title, data;
for (let i = 2; i < args.length; i++) {
  if (args[i] === '--topic') topic = args[++i];
  else if (args[i] === '--id') id = args[++i];
  else if (args[i] === '--title') title = args[++i];
  else if (args[i] === '--data') data = JSON.parse(args[++i]);
}
const payload = JSON.stringify({
  topic, id, title, ...(data !== undefined && { data }),
  runId: process.env[${JSON.stringify(AUTOMATION_RUN_ENV)}] || '',
}) + '\\n';
const conn = createConnection(process.env.PF_DAEMON_SOCKET);
let reply = '';
conn.on('data', chunk => { reply += chunk.toString('utf8'); });
conn.on('end', () => process.exit(reply.trim() === '200' ? 0 : 1));
conn.on('error', () => process.exit(1));
conn.end(payload);
`, { mode: 0o755 });
}
