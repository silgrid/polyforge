// gitident.test.ts — the doctor's "git identity" row (polyforge#286 dev.30 GITID). Every git is a real git child
// process whose HOME is a temporary directory and which reads no system config (seams.identityEnv): nothing here
// reads the machine's own ~/.gitconfig.

import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lookPathSync } from '@polyforge/pf-core/exec';
import { gitIdentityCheck } from '../../src/verbs/doctor/gitident.ts';
import { doctorChecks, zeroStatus, type DoctorRun } from '../../src/verbs/doctor/ladder.ts';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { deadSocket, doctorJSON, find, machine, Temps } from './helpers.ts';

const t = new Temps();
const saved = { ...seams };
beforeEach(() => {
  seams.identityEnv = ['GIT_CONFIG_NOSYSTEM=1'];
});
afterEach(async () => {
  Object.assign(seams, saved);
  await t.cleanup();
});
const T = { timeout: 60_000 };
const realGit = lookPathSync('git', process.env.PATH ?? '')!;
const noreply = '1234+owner@users.noreply.github.com';
const company = 'owner@gmicloud.example';
const ownerSample = `[user]\n\tname = Owner Name\n\temail = ${noreply}\n` +
  '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n' +
  '[includeIf "hasconfig:remote.*.url:git@github.com:GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n';

function writeOwner(home: string, gitconfig = ownerSample) {
  writeFileSync(join(home, '.gitconfig'), gitconfig);
  writeFileSync(join(home, '.gitconfig-gmicloud'), `[user]\n\temail = ${company}\n`);
}

/** A clone directly under ws/.repo/ whose origin is url. */
function clone(home: string, ws: string, name: string, url: string): string {
  const dir = join(ws, '.repo', name);
  mkdirSync(dir, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync(realGit, ['init', '-q', dir], { env });
  execFileSync(realGit, ['-C', dir, 'remote', 'add', 'origin', url], { env });
  return dir;
}

const run = (over: Partial<DoctorRun>): DoctorRun => ({ present: [], sockOK: true, status: zeroStatus(), dirs: null, firstCell: null, cell: 'default', ...over }) as DoctorRun;

test('the doctor reports a host-level git identity row: warn without a default identity, pass with the owner sample', T, async () => {
  assert.ok(doctorChecks.some((d) => d.name === 'git identity' && d.need === 0 && d.scope === 'host'));
  const m = machine(t, deadSocket(t), ['p']);
  const env = { ...m.env, PATH: process.env.PATH ?? '' };
  const bare = await doctorJSON(env);
  const row = find(bare.doc, 'git identity');
  assert.equal(row.status, 'warn', row.detail);
  assert.ok(row.detail.includes('no default git identity (user.name, user.email)'), row.detail);
  assert.ok(row.detail.includes('设置 › 主机 › Git 与 GitHub'), row.detail);
  assert.equal(bare.doc.checks.find((c) => c.name === 'git identity')!.cell, undefined);

  writeOwner(m.home);
  clone(m.home, m.ws.p!, 'app', 'https://github.com/GMISWE/app.git');
  const ok = await doctorJSON(env);
  assert.deepEqual(find(ok.doc, 'git identity'), { status: 'pass', detail: `default identity Owner Name <${noreply}>; 1 repository clone(s) resolve a committer identity` });
  // warn-only: the verdict never moves the exit code or ok
  assert.deepEqual([bare.code, bare.doc.ok], [ok.code, ok.doc.ok]);
});

test('a clone whose remote no rule covers warns once git finds no identity for it', T, async () => {
  const home = t.dir('gi-home-');
  const ws = t.dir('gi-ws-');
  const other = t.dir('gi-ws2-');
  // no default email, and git may not guess one (user.useConfigOnly): only the rule's remotes resolve
  writeOwner(home, '[user]\n\tname = Owner Name\n\tuseConfigOnly = true\n' + ownerSample.split('\n').slice(3).join('\n'));
  clone(home, ws, 'app', 'https://github.com/GMISWE/app.git');
  const lost = clone(home, ws, 'lib', 'https://github.com/other/lib.git');
  const elsewhere = clone(home, other, 'tool', 'git@gitlab.example.com:team/tool.git');
  clone(home, other, 'kit', 'git@github.com:GMISWE/kit.git');
  // the union of every Cell's mapped directories (r.dirs), each judged once
  const r = run({ env: { HOME: home, PATH: process.env.PATH ?? '' }, dirs: new Map([[ws, ['p']], [other, ['q']]]) });
  const [status, detail] = await gitIdentityCheck(r);
  assert.equal(status, 'warn');
  assert.ok(detail.startsWith('no default git identity (user.email) in ~/.gitconfig'), detail);
  assert.ok(detail.includes(`2 repository clone(s) resolve no committer identity from their remote: ${lost}: `), detail);
  assert.ok(detail.includes(`${elsewhere}: `), detail);
  assert.ok(!detail.includes(join(ws, '.repo', 'app')) && !detail.includes('kit'), detail);
  // with the default identity back, every clone resolves
  writeOwner(home);
  assert.deepEqual(await gitIdentityCheck(r), ['pass', `default identity Owner Name <${noreply}>; 4 repository clone(s) resolve a committer identity`]);
});

test('a git older than 2.36 warns only when ~/.gitconfig has hasconfig:remote.*.url includes', T, async () => {
  const bin = t.dir('gi-bin-');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a; do [ "$a" = version ] && { echo "git version 2.30.2"; exit 0; }; done\nexec ${realGit} "$@"\n`, { mode: 0o755 });
  const home = t.dir('gi-home-');
  const r = run({ env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}` }, dirs: new Map() });
  writeFileSync(join(home, '.gitconfig'), `[user]\n\tname = Owner Name\n\temail = ${noreply}\n`);
  assert.deepEqual(await gitIdentityCheck(r), ['pass', `default identity Owner Name <${noreply}>; 0 repository clone(s) resolve a committer identity`]);
  writeOwner(home);
  const [status, detail] = await gitIdentityCheck(r);
  assert.equal(status, 'warn');
  assert.ok(detail.startsWith('git 2.30.2 is older than 2.36: the includeIf "hasconfig:remote.*.url:…" rules in ~/.gitconfig are ignored'), detail);
});

test('the row skips without HOME and warns when git does not run', T, async () => {
  assert.deepEqual(await gitIdentityCheck(run({ env: { PATH: process.env.PATH ?? '' } })), ['skip', 'not run: HOME is not set (git reads the default identity from ~/.gitconfig)']);
  const [status, detail] = await gitIdentityCheck(run({ env: { HOME: t.dir('gi-home-'), PATH: t.dir('gi-empty-') }, dirs: new Map() }));
  assert.equal(status, 'warn');
  assert.ok(detail.startsWith('git does not run (exec: "git": executable file not found in $PATH)'), detail);
});
