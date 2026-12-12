// carries: apps/desktop/src/main/ssh-session.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SshConnection } from '../src/main/ssh-session.ts';

type Entry = { filename: string; attrs: { isDirectory(): boolean } };
const entry = (filename: string, dir: boolean): Entry => ({ filename, attrs: { isDirectory: () => dir } });

type Sftp = {
  realpath(path: string, done: (error: Error | undefined, real: string) => void): void;
  readdir(path: string, done: (error: Error | undefined, list: Entry[]) => void): void;
  end(): void;
};

class Client extends EventEmitter {
  ended = 0;
  readonly tree: Record<string, Entry[]>;
  constructor(tree: Record<string, Entry[]>) { super(); this.tree = tree; }
  exec(): boolean { return assert.fail('no exec'); }
  connect() { assert.fail('already connected'); }
  end() { this.emit('end'); }
  destroy() { this.emit('close'); }
  sftp(cb: (error: Error | undefined, sftp: Sftp) => void) {
    cb(undefined, {
      realpath: (path, done) => done(undefined, path === '.' ? '/home/me' : path.replace(/\/+$/, '') || '/'),
      readdir: (path, done) => this.tree[path] ? done(undefined, this.tree[path]) : done(new Error('No such file'), []),
      end: () => { this.ended++; },
    });
    return true;
  }
}

test('SFTP lists only subdirectories, sorted, with the login home; a missing path is an error', async () => {
  const client = new Client({
    '/home/me': [entry('.', true), entry('..', true), entry('notes.txt', false), entry('src', true), entry('a', true), entry('link', false)],
    '/': Array.from({ length: 5 }, (_, i) => entry(`d${4 - i}`, true)),
  });
  const connection = new SshConnection(client);
  assert.deepEqual(await connection.listDirectories('.'), { path: '/home/me', home: '/home/me', directories: ['a', 'src'], truncated: false });
  assert.deepEqual(await connection.listDirectories('/', 3), { path: '/', home: '/home/me', directories: ['d0', 'd1', 'd2'], truncated: true });
  await assert.rejects(connection.listDirectories('/missing'), /No such file/);
  assert.equal(client.ended, 3);
});
