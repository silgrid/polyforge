// fake-pf.ts — a stand-in pf for the replay's own tests (selftest.test.ts): it exercises what a real pf
// leans on — the env, a config file, the engine socket, stdout/stderr and the exit code — with no Go and no
// TS pf. `fake-pf echo <word>`: GET /profiles, POST /echo {"word":<word>} on PF_DAEMON_SOCKET, print the
// answer, the config file's first line and HOME; `fake-pf fail`: an envelope on stderr, exit 1.

import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function call(socketPath: string, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-PF-Profile': 'default' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main(argv: string[]): Promise<number> {
  const [verb, word] = argv;
  if (verb === 'fail') {
    process.stderr.write(JSON.stringify({ code: 'CORE-409', detail: `refused at ${process.env.HOME ?? ''}` }) + '\n');
    return 1;
  }
  const sock = process.env.PF_DAEMON_SOCKET ?? '';
  await call(sock, 'GET', '/profiles');
  const echo = await call(sock, 'POST', '/echo', JSON.stringify({ word }));
  const cfg = readFileSync(join(process.env.XDG_CONFIG_HOME ?? '', 'polyforge', 'cli.toml'), 'utf8').split('\n')[0];
  process.stdout.write(`${echo.status} ${echo.body}\n${cfg}\nhome ${process.env.HOME}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`fake-pf: ${(err as Error).message}\n`);
    process.exitCode = 3;
  },
);
