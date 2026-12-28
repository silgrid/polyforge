import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { darwinUninstallPlatform } from '../darwin.ts';
import { claimHostOp, readHostOp, readHostOpEvents } from '../state.ts';
import { uninstallPlatform } from '../uninstall-linux.ts';
import { runUninstall } from '../uninstall.ts';

const version = '0.3.0-rc.5';
const reply = (stdout, code = 0) => ({ code, stdout, stderr: '' });
const platforms = [
  ['linux', (account, layout, cmd, services) => uninstallPlatform(account, layout, version, cmd, services)],
  ['darwin', (account, layout, cmd, services) => darwinUninstallPlatform(account, layout, version, cmd, services)],
];

function fixture(t, port = 30555) {
  const home = mkdtempSync(join(tmpdir(), 'hostop-uninstall-actions-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home };
  const layout = { install: join(home, 'installation'), state: join(home, 'station'), entry: join(home, 'bin/pf') };
  mkdirSync(join(layout.install, 'releases', version, 'bin'), { recursive: true });
  mkdirSync(join(layout.state, 'host'), { recursive: true });
  mkdirSync(join(home, 'bin'));
  writeFileSync(layout.entry, 'wrapper');
  if (port !== undefined) writeFileSync(join(layout.state, 'host/host.json'), JSON.stringify({ port }));
  const calls = [];
  let active = true, heldAtStop = false, answer = () => reply('');
  const services = {
    lang: 'C.UTF-8', async start() {}, async restartIdentity() { return null; },
    async isActive(p) { calls.push(['isActive', p]); return active; },
    async stop(p) { heldAtStop = existsSync(join(layout.state, 'host/hold')); calls.push(['stop', p]); active = false; },
  };
  const cmd = async (file, args, cwd) => { calls.push([file, args, cwd]); return answer(file, args); };
  const bin = join(layout.install, 'releases', version, 'bin/pf');
  const pf = action => calls.some(([file, args]) => file === bin && args.includes(action) && args.at(-1) === '--host');
  return { account, layout, services, calls, cmd, pf, held: () => heldAtStop, setAnswer: fn => { answer = fn; } };
}

test('shared uninstall actions reject malformed pause and resume replies', async t => {
  for (const [label, make] of platforms) {
    await t.test(label, async t => {
      const f = fixture(t);
      const p = make(f.account, f.layout, f.cmd, f.services);
      const cases = [
        ['pause', () => reply('not json'), 'hostop-pause-failed'],
        ['pause', () => reply('{"paused":false,"idle":true}'), 'hostop-pause-failed'],
        ['pause', () => reply('{"paused":true,"idle":"yes"}'), 'hostop-pause-failed'],
        ['pause', () => reply('{"paused":true,"idle":true}', 1), 'hostop-pause-failed'],
        ['resume', () => reply('not json'), 'hostop-resume-failed'],
        ['resume', () => reply('{"paused":true}'), 'hostop-resume-failed'],
        ['resume', () => reply('{"paused":false}', 1), 'hostop-resume-failed'],
      ];
      for (const [action, answer, code] of cases) {
        f.setAnswer(answer);
        await assert.rejects(action === 'pause' ? p.pause() : p.resume(), error => error.message === code);
      }
      f.setAnswer((_, args) => reply(args.includes('pause') ? '{"paused":true,"idle":true}' : '{"paused":false}'));
      assert.equal(await p.pause(), true);
      await p.resume();
      assert.equal(f.pf('pause') && f.pf('resume'), true);
    });
  }
});

test('shared uninstall actions use the custom configured port through stop and removal', async t => {
  for (const [label, make] of platforms) {
    await t.test(label, async t => {
      const f = fixture(t, 30555);
      f.setAnswer((_, args) => reply(args.includes('pause') ? '{"paused":true,"idle":true}' : '{"paused":false}'));
      const p = make(f.account, f.layout, f.cmd, f.services);
      assert.equal(await p.pause(), true);
      await p.resume();
      await p.stop();
      assert.deepEqual(f.calls.filter(([name]) => name === 'isActive' || name === 'stop'),
        [['isActive', 30555], ['isActive', 30555], ['stop', 30555]]);
      assert.equal(f.held(), true);
      const flags = ['--config', join(f.layout.state, 'config/config.toml'), '--socket', join(f.layout.state, 'engine/daemon.sock')];
      assert.deepEqual(f.calls.filter(([file]) => file === join(f.layout.install, 'releases', version, 'bin/pf')).map(([, a]) => a),
        [['--json', 'pause', '--host'], ['--json', 'resume', '--host']].map(extra => [...flags, ...extra]));
      await p.removeFiles();
      assert.equal(existsSync(f.layout.install), false);
      assert.equal(existsSync(f.layout.entry), false);
      assert.equal(existsSync(f.layout.state), true);
      await p.removeState();
      assert.equal(existsSync(f.layout.state), false);
    });
  }
});

test('cancelling while paused resumes on the platform port and keeps files', async t => {
  for (const [label, make] of platforms) {
    await t.test(label, async t => {
      const f = fixture(t, 30556);
      const state = { id: 'op_cancel_fixture', kind: 'uninstall', from: version, step: 'claim', phase: 'running' };
      const journal = [];
      const run = {
        read() { return { ...state }; },
        update(patch) { Object.assign(state, patch); journal.push({ ...patch }); return this.read(); },
        append(event) { journal.push(event); },
        closeRequests(expected) {
          if (this.read().request !== expected) return false;
          state.requestsClosed = true;
          return true;
        },
        finish(event) { journal.push(event); state.terminal = event.ev; },
      };
      f.setAnswer((_, args) => {
        if (!args.includes('pause')) return reply('{"paused":false}');
        state.request = 'cancel';
        return reply('{"paused":true,"idle":false}');
      });
      assert.equal(await runUninstall(run, make(f.account, f.layout, f.cmd, f.services)), 'rolled-back');
      assert.equal(state.terminal, 'rolled-back');
      assert.deepEqual(journal.at(-1), { ev: 'rolled-back', code: 'cancelled' });
      assert.deepEqual(f.calls.filter(([name]) => name === 'isActive' || name === 'stop'), [['isActive', 30556], ['isActive', 30556]]);
      assert.equal(f.pf('pause') && f.pf('resume'), true);
      assert.equal(existsSync(f.layout.install), true);
      assert.equal(existsSync(f.layout.entry), true);
      assert.equal(existsSync(join(f.layout.state, 'host/hold')), false);
    });
  }
});

test('an uninstall asks again every two seconds, goes on the first time the host is idle and logs one wait', async t => {
  for (const [label, make] of platforms) {
    await t.test(label, async t => {
      const f = fixture(t), host = join(f.layout.state, 'host'), slept = [];
      f.setAnswer(() => reply(`{"paused":true,"idle":${slept.length === 6}}`));
      const { run } = claimHostOp(host, { id: 'op_uninstall', kind: 'uninstall', from: version, cmd: [], client: 'desktop' });
      const platform = { ...make(f.account, f.layout, f.cmd, f.services), sleep: async ms => { slept.push(ms); } };
      assert.equal(await runUninstall(run, platform), 'committed');
      assert.deepEqual(slept, Array(6).fill(2_000));
      assert.equal(readHostOpEvents(host, 'op_uninstall').filter(event => event.detail === 'host-busy').length, 1);
    });
  }
});

test('an uninstall whose pause fails gives the work back', async t => {
  for (const [label, make] of platforms) for (const resumeFails of [false, true]) {
    await t.test(`${label}${resumeFails ? ', and the resume fails too' : ''}`, async t => {
      const f = fixture(t), host = join(f.layout.state, 'host');
      const asked = [];
      f.setAnswer((_, args) => {
        const action = args.includes('pause') ? 'pause' : 'resume';
        asked.push(action);
        if (action === 'resume') return reply('{"paused":false}', resumeFails ? 1 : 0);
        return asked.length === 1 ? reply('{"paused":true,"idle":false}') : reply('', 1);
      });
      const { run } = claimHostOp(host, { id: 'op_uninstall', kind: 'uninstall', from: version, cmd: [], client: 'desktop' });
      const platform = { ...make(f.account, f.layout, f.cmd, f.services), sleep: async () => {} };
      assert.equal(await runUninstall(run, platform), 'failed');
      assert.deepEqual(asked, ['pause', 'pause', 'resume']);
      assert.equal(readHostOpEvents(host, 'op_uninstall').at(-1).code, 'hostop-pause-failed');
      assert.equal(readHostOp(host), null);
      assert.equal(existsSync(f.layout.install), true);
    });
  }
});
