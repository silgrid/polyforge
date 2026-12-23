import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import { localForge } from './forge.mjs';
import { repoCloneDir } from '@polyforge/workspace';

// Only the remote PR service is local. Production still publishes and cleans branches via Git.
const [, , home, command, action, ...args] = process.argv;
const arg = name => args[args.indexOf(name) + 1];
// The round's target branch asks for no checks.
if (command === 'api' && args.at(-1).includes('/rules/branches/')) {
  console.log('[[]]');
  process.exit(0);
}
const source = repoCloneDir(home, 'project');
const forge = localForge({ repo: source, env: process.env });
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (command !== 'pr') throw Error('Expected a pull request');
const branch = action === 'merge' ? git('branch', '--show-current') : arg('--head');
const file = join(source, '.git', `pull-${encodeURIComponent(branch)}`);
const repo = { dir: process.cwd(), branch };
const head = git('rev-parse', 'HEAD');
const input = { head, repo };
const { published, merged } = await forge.inspect(input);
const url = `file://${file}`;
if (action === 'list') {
  console.log(JSON.stringify(existsSync(file) ? [{ number: 1, url, headRefOid: published ?? head,
    state: merged ? 'MERGED' : 'OPEN', mergeCommit: merged ? { oid: merged } : undefined }] : []));
} else if (action === 'create' && published === head) {
  writeFileSync(file, arg('--title'));
  console.log(url);
} else if (action === 'merge' && arg('--match-head-commit') === head) {
  const wi = readFileSync(file, 'utf8');
  const base = git('-C', source, 'rev-parse', 'main');
  if (!(await forge.merge({ ...input, wi, base })).commit) throw Error('Base moved');
  if (process.env.SC_MERGE) {
    const socket = connect(process.env.SC_MERGE);
    socket.end(wi);
    await once(socket, 'close');
  }
} else throw Error('Unsupported local pull request');
