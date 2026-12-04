// fake-pf.ts — a stand-in pf for the replay's own tests (selftest.test.ts): it exercises what a real pf
// leans on — the env, a config file, the engine socket, stdout/stderr and the exit code — with no Go and no
// TS pf. `fake-pf echo <word>`: GET /profiles, POST /echo {"word":<word>} on PF_DAEMON_SOCKET, print the
// answer, the config file's first line and HOME; `fake-pf fail`: an envelope on stderr, exit 1;
// `fake-pf tree`: print the working directory, lanes/a/workflow.yaml and the symlink cur under it, whether
// out.txt is there (then write it), PF_PROFILE, and GET /profiles on PF_DAEMON_SOCKET.

import { request } from 'node:http';
import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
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
  if (verb === 'tree') {
    const out = [`cwd ${process.cwd()}`, `yaml ${readFileSync('lanes/a/workflow.yaml', 'utf8').trim()}`];
    let link = '-';
    try {
      link = readlinkSync('cur');
    } catch {
      // no symlink
    }
    out.push(`link ${link}`, `out ${existsSync('out.txt') ? 'present' : 'absent'}`, `profile ${process.env.PF_PROFILE ?? '-'}`);
    writeFileSync('out.txt', 'x');
    const r = await call(sock, 'GET', '/profiles');
    out.push(`profiles ${r.status} ${r.body}`);
    process.stdout.write(out.join('\n') + '\n');
    return 0;
  }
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
