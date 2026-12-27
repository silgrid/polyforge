// A stand-in pf for the replay's own tests: `fail` prints an envelope on stderr and exits 1; `tree` prints the
// working directory, lanes/a/LANE.md and the symlink cur under it, whether out.txt is there (then writes it),
// PF_PROFILE, and GET /profiles on PF_DAEMON_SOCKET.

import { request } from 'node:http';
import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';

if (process.argv[2] === 'fail') {
  process.stderr.write(JSON.stringify({ code: 'CORE-409', detail: `refused at ${process.env.HOME}` }) + '\n');
  process.exit(1);
}
const profiles = await new Promise<string>((resolve, reject) => {
  request({ socketPath: process.env.PF_DAEMON_SOCKET, path: '/profiles' }, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (c: string) => { body += c; }).on('end', () => resolve(`${res.statusCode} ${body}`));
  }).on('error', reject).end();
});
const link = existsSync('cur') ? readlinkSync('cur') : '-';
process.stdout.write([
  `cwd ${process.cwd()}`, `lane ${JSON.stringify(readFileSync('lanes/a/LANE.md', 'utf8'))}`, `link ${link}`,
  `out ${existsSync('out.txt') ? 'present' : 'absent'}`, `profile ${process.env.PF_PROFILE ?? '-'}`, `profiles ${profiles}`, '',
].join('\n'));
writeFileSync('out.txt', 'x');
