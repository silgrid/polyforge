// carries: apps/desktop/src/main/ssh-session.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SshConnection } from '../src/main/ssh-session.ts';

class Channel extends EventEmitter {
  stderr = new EventEmitter();
  input = '';
  write(text: string) { this.input += text; return true; }
  end() {}
  close() { this.emit('close'); }
}

class Session extends EventEmitter {
  channel = new Channel();
  command = '';
  exec(command: string, options: object, cb: (error: undefined, channel: Channel) => void) {
    this.command = command;
    assert.deepEqual(options, {});
    cb(undefined, this.channel);
    return true;
  }
  connect() { assert.fail('already connected'); }
  sftp(): boolean { return assert.fail('no sftp'); }
  end() { this.emit('end'); }
  destroy() { this.emit('close'); }
}

test('SSH argv quotes data literally and preserves exact output and separate stdin', async () => {
  const session = new Session();
  const connection = new SshConnection(session);
  const args = ["a'b", '$HOME ; (literal)', '', 'hé\nline', '--other'];
  const input = 'stdin only\n';
  const result = connection.execArgv([process.execPath, '-e',
    'process.stdout.write(JSON.stringify(process.argv.slice(1)) + "\\n"); process.stderr.write("é"); process.exitCode = 7;',
    '--', ...args], input);
  await Promise.resolve();
  assert.equal(session.channel.input, input);
  assert.equal(session.command.includes(input), false);
  const shell = spawnSync('sh', ['-c', session.command], { input });
  assert.equal(shell.error, undefined);
  session.channel.emit('data', shell.stdout);
  for (const byte of shell.stderr) session.channel.stderr.emit('data', Buffer.from([byte]));
  session.channel.emit('exit', shell.status);
  session.channel.close();
  assert.deepEqual(await result, { code: 7, stdout: `${JSON.stringify(args)}\n`, stderr: 'é' });
});

test('SSH argv does not fabricate an exit code after disconnect, and refuses NUL', async () => {
  const session = new Session();
  const connection = new SshConnection(session);
  await assert.rejects(connection.execArgv(['printf', 'bad\0arg'], null), /Invalid SSH argv/);
  assert.equal(session.command, '');
  const result = connection.execArgv(['printf', 'x'], null);
  session.destroy();
  await assert.rejects(result, /did not report an exit code/);
  await assert.rejects(connection.execArgv(['printf', 'x'], null), /connection is closed/);
});
