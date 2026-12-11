import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { claimHostOp } from '../state.ts';

const [mode, root] = process.argv.slice(2);
const dir = join(root, 'host');
const id = 'op_fault';
const begin = { id, kind: 'upgrade', cmd: ['node', 'hostop.mjs', 'upgrade', '--op', id], client: 'test' };
const again = { id, resume: true };

async function checkpoint(value) {
  const next = once(process, 'message');
  process.send(value);
  const [message] = await next;
  assert.equal(message, 'go');
}

function open(claim = begin) {
  const result = claimHostOp(dir, claim);
  assert.ok(result.run, result.status);
  return result.run;
}

switch (mode) {
  case 'checkpoint': {
    const run = open();
    fs.writeFileSync(join(dir, 'fake-snapshot'), 'A\n');
    run.update({ step: 'migrate', snapshot: 'snap-A', touched: true });
    run.append({ ev: 'start' });
    await checkpoint('migrate');
    assert.throws(() => run.read(), /ownership/);
    process.send('ownership-lost');
    break;
  }
  case 'replay': {
    await checkpoint('ready');
    const result = claimHostOp(dir, again);
    if (result.status === 'resumed') {
      const { run } = result;
      const { step, snapshot, touched, request, attempt } = run.read();
      await checkpoint({ status: result.status, cursor: [step, snapshot, touched, request, attempt] });
      assert.equal(run.read().step, 'migrate');
      assert.equal(fs.readFileSync(join(dir, 'fake-snapshot'), 'utf8'), 'A\n');
      fs.appendFileSync(join(dir, 'fake-migrate'), 'migrate\n');
      run.append({ ev: 'done' });
      run.finish({ ev: 'committed' });
      process.send('committed');
    } else {
      process.send({ status: result.status });
    }
    break;
  }
  case 'before-terminal-sync':
  case 'before-archive': {
    const run = open();
    run.update({ step: 'verify' });
    run.append({ ev: 'done' });
    const journal = join(dir, 'ops', `${id}.jsonl`);
    const sync = fs.fsyncSync;
    const synced = new Set();
    fs.fsyncSync = (fd) => {
      const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (path === journal && mode === 'before-terminal-sync') process.kill(process.pid, 'SIGKILL');
      sync(fd);
      synced.add(path);
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === join(dir, 'host-op.last.json')) {
        assert.ok(synced.has(journal), 'terminal file was not synced');
        assert.ok(synced.has(join(dir, 'ops')), 'journal directory was not synced');
        process.kill(process.pid, 'SIGKILL');
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    await new Promise((resolve) => process.send('finishing', resolve));
    run.finish({ ev: 'committed' });
    assert.fail('archive fault did not fire');
    break;
  }
  case 'request': {
    const run = open();
    const { request } = run.read();
    await checkpoint('read');
    assert.equal(run.update({ step: 'drain' }).request, 'force');
    assert.equal(run.closeRequests(request), false);
    await checkpoint('changed');
    assert.equal(run.closeRequests('force'), false);
    assert.equal(run.closeRequests(run.read().request), true);
    await checkpoint('closed');
    break;
  }
  case 'stuck': {
    const run = open();
    run.update({ phase: 'stuck', step: 'restore', snapshot: 'snap-A' });
    run.finish({ ev: 'failed' });
    process.send('stuck');
    break;
  }
  case 'retry-stuck': {
    const run = open(again);
    await checkpoint('resumed');
    run.finish({ ev: 'failed' });
    process.send('stuck');
    break;
  }
  default:
    assert.fail(`unknown mode: ${mode}`);
}
process.disconnect();
