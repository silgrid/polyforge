// Stands in for the host Bundle's AIHub binary: the verbs of `pf aihub` an install, an upgrade and the supervisor use,
// over a one-file store. A `migrate-fails` file beside it makes its version need a migration that fails.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
const data = option('--data-dir'), db = join(data, 'aihub.db');
const store = (dir, bytes) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'aihub.db'), bytes); };

if (args[0] === 'init') {
  if (!existsSync(db)) store(data, 'store');
  if (args.includes('--key-out')) writeFileSync(option('--key-out'), 'key\n');
  console.log('usr_fixture');
} else if (args[0] === 'snapshot') {
  const out = option('--out'), bytes = readFileSync(db);
  store(out, bytes);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ format: 1, source: data,
    db: { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }));
} else if (args[0] === 'restore') {
  renameSync(data, option('--aside'));
  cpSync(option('--from'), data, { recursive: true });
} else if (args[0] === 'migrate') {
  if (existsSync(new URL('./migrate-fails', import.meta.url))) process.exit(args.includes('--check') ? 3 : 1);
} else {
  const [host, port] = option('--listen').split(':');
  createServer((_, res) => res.writeHead(401, { 'content-type': 'application/json' }).end('{"code":"AUTH-401"}')).listen(+port, host);
  process.on('SIGTERM', () => process.exit(0));
}
