// carries: packages/host/src/git-identity.ts
// Every git here is a real git child process whose HOME is a temporary directory (no system config): nothing reads or
// writes the machine's own ~/.gitconfig.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createGitIdentity, normalizeRemote, rulePatterns, supportsHasconfig, withoutRule } from '../src/git-identity.ts';
import { PfError } from '@polyforge/kernel';

function fixture(home: string) {
  const service = createGitIdentity({ home, env: { PATH: process.env.PATH } });
  const user = { kind: 'user' } as const;
  const signal = new AbortController().signal;
  return {
    status: () => service.read(user, { verify }, signal),
    act: (body: Record<string, unknown>, verify: () => void) => service.change(user, { body, verify }, signal),
  };
}

const T = { timeout: 60_000 };
const verify = () => {};
const noreply = '1234+owner@users.noreply.github.com';
const company = 'owner@gmicloud.example';
/** The owner's hand-written configuration, as described for the acceptance (comments, odd spacing and all). */
const ownerSample = [
  '# my git config',
  '[user]',
  '\tname = Owner Name',
  `\temail = ${noreply}`,
  '[credential "https://github.com"]',
  '\thelper = ',
  '\thelper = !/usr/bin/gh auth git-credential',
  '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]',
  '    path = ~/.gitconfig-gmicloud',
  '[includeIf "hasconfig:remote.*.url:git@github.com:GMISWE/**"]',
  '    path = ~/.gitconfig-gmicloud',
  '',
].join('\n');

async function home(t: TestContext, gitconfig?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-git-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'home');
  await mkdir(dir);
  if (gitconfig !== undefined) await writeFile(join(dir, '.gitconfig'), gitconfig);
  return { root, home: dir, file: join(dir, '.gitconfig') };
}

function git(homeDir: string, cwd: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile('git', args, { cwd, env: { HOME: homeDir, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' } }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

/** The committer email git resolves in a fresh repository whose origin is url (null when git finds no identity). */
async function resolvedEmail(root: string, homeDir: string, url: string): Promise<string | null> {
  const repo = await mkdtemp(join(root, 'repo-'));
  assert.equal((await git(homeDir, repo, 'init', '-q')).code, 0);
  assert.equal((await git(homeDir, repo, 'remote', 'add', 'origin', url)).code, 0);
  const ran = await git(homeDir, repo, 'var', 'GIT_COMMITTER_IDENT');
  return ran.code === 0 ? /<([^>]*)>/.exec(ran.stdout)![1] : null;
}

const managed = (homeDir: string) => readdirSync(join(homeDir, '.config/polyforge/git-identity'));

test('a rule normalizes what the owner pastes and covers https, https with userinfo, ssh:// and scp remotes', T, () => {
  for (const typed of ['github.com/GMISWE', ' github.com/GMISWE/** ', 'https://github.com/GMISWE', 'https://tok@github.com/GMISWE/',
    'git@github.com:GMISWE', 'ssh://git@github.com/GMISWE/*', 'GitHub.com/GMISWE']) {
    assert.equal(normalizeRemote(typed), 'github.com/GMISWE', typed);
  }
  assert.equal(normalizeRemote('gitlab.example.com'), 'gitlab.example.com');
  assert.equal(normalizeRemote('https://gitlab.example.com/a/b.git'), 'gitlab.example.com/a/b');
  for (const bad of ['', 'github.com/a b', 'github.com/"x"', 'https://github.com:22/x', 'host/../x', 'github.com/x\\y', 'a\nb', 7]) {
    assert.throws(() => normalizeRemote(bad), (error: PfError) => error.httpStatus === 400, String(bad));
  }
  assert.deepEqual(rulePatterns('github.com/GMISWE'),
    ['https://github.com/GMISWE/**', 'https://*@github.com/GMISWE/**', 'ssh://*@github.com/GMISWE/**', '*@github.com:GMISWE/**']);
  assert.deepEqual(rulePatterns('gitlab.example.com'),
    ['https://gitlab.example.com/**', 'https://*@gitlab.example.com/**', 'ssh://*@gitlab.example.com/**', '*@gitlab.example.com:*', '*@gitlab.example.com:*/**']);
  assert.equal(supportsHasconfig('2.43.0'), true);
  assert.equal(supportsHasconfig('2.36.0'), true);
  assert.equal(supportsHasconfig('2.35.9'), false);
  assert.equal(supportsHasconfig('3.0'), true);
});

test('the owner sample built on this page resolves the company email for GMISWE remotes and the default elsewhere', T, async t => {
  const h = await home(t);
  const identity = fixture(h.home);
  await identity.act({ action: 'default', name: 'Owner Name', email: noreply }, verify);
  const status = await identity.act({ action: 'add', remote: 'github.com/GMISWE/**', email: company }, verify);
  assert.deepEqual(status.default, { name: 'Owner Name', email: noreply });
  assert.equal(status.rules.length, 1);
  assert.deepEqual({ ...status.rules[0], id: '' }, { id: '', remote: 'github.com/GMISWE', email: company, patterns: rulePatterns('github.com/GMISWE') });
  assert.deepEqual(status.manual, []);
  assert.equal(status.git.state, 'ready');
  for (const url of ['https://github.com/GMISWE/x', 'https://github.com/GMISWE/x.git', 'https://tok@github.com/GMISWE/x',
    'https://user:pass@github.com/GMISWE/x', 'ssh://git@github.com/GMISWE/x', 'git@github.com:GMISWE/x.git', 'https://github.com/GMISWE/sub/x']) {
    assert.equal(await resolvedEmail(h.root, h.home, url), company, url);
  }
  for (const url of ['https://github.com/other/x', 'https://github.com/GMISWEX/y', 'git@github.com:other/x.git', 'https://gitlab.example.com/GMISWE/x']) {
    assert.equal(await resolvedEmail(h.root, h.home, url), noreply, url);
  }
  // the include file holds the rule's [user] and nothing names it but its own sections
  const [name] = managed(h.home);
  assert.match(name, /^[0-9a-f]{8}\.gitconfig$/);
  const include = await readFile(join(h.home, '.config/polyforge/git-identity', name), 'utf8');
  assert.match(include, /^# Managed by Polyforge/);
  assert.match(include, new RegExp(`email = ${company}`));
  // a host-wide rule also covers scp remotes with and without a group
  await identity.act({ action: 'add', remote: 'gitlab.example.com', name: 'GL', email: 'gl@example.com' }, verify);
  for (const url of ['git@gitlab.example.com:repo.git', 'git@gitlab.example.com:a/b.git', 'https://gitlab.example.com/a/b', 'ssh://git@gitlab.example.com/a']) {
    assert.equal(await resolvedEmail(h.root, h.home, url), 'gl@example.com', url);
  }
});

test('manual includes stay byte for byte while rules come and go', T, async t => {
  const h = await home(t, ownerSample);
  await writeFile(join(h.home, '.gitconfig-gmicloud'), `[user]\n\temail = ${company}\n`);
  const identity = fixture(h.home);
  const before = await identity.status();
  assert.deepEqual(before.default, { name: 'Owner Name', email: noreply });
  assert.deepEqual(before.rules, []);
  assert.deepEqual(before.manual, [{ path: '~/.gitconfig-gmicloud', conditions: ['hasconfig:remote.*.url:https://github.com/GMISWE/**',
    'hasconfig:remote.*.url:git@github.com:GMISWE/**'], email: company }]);
  // a rule on a pattern the owner wrote by hand is refused, and nothing is written
  await assert.rejects(identity.act({ action: 'add', remote: 'github.com/GMISWE', email: 'x@example.com' }, verify),
    (error: PfError) => error.httpStatus === 409 && error.detail.includes('~/.gitconfig-gmicloud'));
  assert.equal(await readFile(h.file, 'utf8'), ownerSample);
  assert.equal(existsSync(join(h.home, '.config/polyforge/git-identity')) ? managed(h.home).length : 0, 0);

  const one = await identity.act({ action: 'add', remote: 'gitlab.example.com/team', email: 'a@example.com' }, verify);
  const afterOne = await readFile(h.file, 'utf8');
  assert.ok(afterOne.startsWith(ownerSample), afterOne);
  const two = await identity.act({ action: 'add', remote: 'git.example.org', name: 'Org', email: 'b@example.com' }, verify);
  const idOne = one.rules[0].id;
  const idTwo = two.rules.find(rule => rule.id !== idOne)!.id;
  const afterTwo = await readFile(h.file, 'utf8');
  assert.ok(afterTwo.startsWith(afterOne));
  // the company email still resolves through the manual include
  assert.equal(await resolvedEmail(h.root, h.home, 'https://github.com/GMISWE/x'), company);
  assert.equal(await resolvedEmail(h.root, h.home, 'https://gitlab.example.com/team/x'), 'a@example.com');

  await identity.act({ action: 'update', id: idOne, remote: 'gitlab.example.com/other', email: 'a2@example.com' }, verify);
  assert.ok((await readFile(h.file, 'utf8')).startsWith(ownerSample));
  assert.equal(await resolvedEmail(h.root, h.home, 'https://gitlab.example.com/other/x'), 'a2@example.com');
  assert.equal(await resolvedEmail(h.root, h.home, 'https://gitlab.example.com/team/x'), noreply);
  // a name or email change alone rewrites only the include file
  const configBefore = await readFile(h.file, 'utf8');
  await identity.act({ action: 'update', id: idTwo, remote: 'git.example.org', name: 'Org 2', email: 'b2@example.com' }, verify);
  assert.equal(await readFile(h.file, 'utf8'), configBefore);
  assert.equal(await resolvedEmail(h.root, h.home, 'git@git.example.org:x/y.git'), 'b2@example.com');

  await identity.act({ action: 'remove', id: idOne }, verify);
  const last = await identity.act({ action: 'remove', id: idTwo }, verify);
  assert.equal(await readFile(h.file, 'utf8'), ownerSample);
  assert.deepEqual(managed(h.home), []);
  assert.deepEqual(last.manual, before.manual);
  assert.deepEqual(last.rules, []);
  await assert.rejects(identity.act({ action: 'remove', id: idOne }, verify), (error: PfError) => error.httpStatus === 404);
});

test('the default identity goes before every include when the file has no [user] yet, and is edited in place after', T, async t => {
  const manual = '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n';
  const h = await home(t, manual);
  await writeFile(join(h.home, '.gitconfig-gmicloud'), `[user]\n\temail = ${company}\n`);
  const identity = fixture(h.home);
  assert.equal(await resolvedEmail(h.root, h.home, 'https://github.com/GMISWE/x'), company);
  await identity.act({ action: 'default', name: 'Station', email: 'station@example.com' }, verify);
  const text = await readFile(h.file, 'utf8');
  assert.ok(text.endsWith(manual), text);
  assert.ok(text.indexOf('[user]') < text.indexOf('[includeIf'));
  assert.equal(await resolvedEmail(h.root, h.home, 'https://github.com/GMISWE/x'), company);
  assert.equal(await resolvedEmail(h.root, h.home, 'https://github.com/other/x'), 'station@example.com');
  await identity.act({ action: 'default', name: 'Owner "Q" Name', email: noreply }, verify);
  const edited = await readFile(h.file, 'utf8');
  assert.equal(edited.match(/\[user\]/g)?.length, 1);
  assert.ok(edited.endsWith(manual));
  assert.deepEqual((await identity.status()).default, { name: 'Owner "Q" Name', email: noreply });
  for (const bad of [{ name: '', email: noreply }, { name: 'x', email: 'nope' }, { name: 'a<b', email: noreply }, { name: 'a\nb', email: noreply }]) {
    await assert.rejects(identity.act({ action: 'default', ...bad }, verify), (error: PfError) => error.httpStatus === 400, JSON.stringify(bad));
  }
  assert.equal(await readFile(h.file, 'utf8'), edited);
  await assert.rejects(identity.act({ action: 'other' }, verify), (error: PfError) => error.httpStatus === 400);
});

test('a held ~/.gitconfig.lock refuses the write and leaves both files alone', T, async t => {
  const h = await home(t, ownerSample);
  await writeFile(`${h.file}.lock`, 'someone else\n');
  const identity = fixture(h.home);
  await assert.rejects(identity.act({ action: 'add', remote: 'gitlab.example.com', email: 'a@example.com' }, verify),
    (error: PfError) => error.httpStatus === 409 && error.detail.includes('.gitconfig.lock'));
  await assert.rejects(identity.act({ action: 'default', name: 'X', email: 'x@example.com' }, verify), (error: PfError) => error.httpStatus === 409);
  assert.equal(await readFile(h.file, 'utf8'), ownerSample);
  assert.equal(await readFile(`${h.file}.lock`, 'utf8'), 'someone else\n');
  assert.deepEqual(managed(h.home), []);
  // a refused verification also leaves the file as it was and drops the lock
  await rm(`${h.file}.lock`);
  await assert.rejects(identity.act({ action: 'add', remote: 'gitlab.example.com', email: 'a@example.com' }, () => { throw new PfError('HTTP-401', 'gone'); }),
    (error: PfError) => error.httpStatus === 401);
  assert.equal(await readFile(h.file, 'utf8'), ownerSample);
  assert.equal(existsSync(`${h.file}.lock`), false);
  assert.deepEqual(managed(h.home), []);
});

test('a symlinked ~/.gitconfig is written through to its target', T, async t => {
  const h = await home(t);
  const target = join(h.root, 'dotfiles-gitconfig');
  await writeFile(target, ownerSample);
  await symlink(target, h.file);
  const identity = fixture(h.home);
  await identity.act({ action: 'add', remote: 'gitlab.example.com', email: 'a@example.com' }, verify);
  assert.ok(lstatSync(h.file).isSymbolicLink());
  assert.ok((await readFile(target, 'utf8')).startsWith(ownerSample));
});

test('withoutRule removes only the sections that name the rule file', T, () => {
  const id = 'abcdef01';
  const dir = '/state/config/git-identity';
  const own = `[includeIf "hasconfig:remote.*.url:https://h/**"]\n\tpath = ${dir}/${id}.gitconfig\n`;
  const mixed = `[includeIf "hasconfig:remote.*.url:https://h/x/**"]\n\tpath = ${dir}/${id}.gitconfig\n\tpath = ~/mine\n`;
  const other = `[includeIf "hasconfig:remote.*.url:https://h/**"]\n\tpath = ${dir}/12345678.gitconfig\n`;
  const text = `[user]\n\temail = a@b\n${own}# keep me\n${mixed}${other}${own}`;
  assert.equal(withoutRule(text, id, dir), `[user]\n\temail = a@b\n# keep me\n${mixed}${other}`);
});

test('a config directory of the host\'s own keeps the managed files out of the account\'s ~/.config/polyforge', T, async t => {
  const h = await home(t);
  const configDir = join(h.root, 'state', 'config');
  const service = createGitIdentity({ home: h.home, env: { PATH: process.env.PATH }, configDir });
  const user = { kind: 'user' } as const;
  const status = await service.change(user, { body: { action: 'add', remote: 'github.com/GMISWE', email: company }, verify },
    new AbortController().signal);
  assert.equal(status.rules.length, 1);
  assert.equal(status.managedDir, join(configDir, 'git-identity') + '/');
  const [name] = readdirSync(join(configDir, 'git-identity'));
  assert.match(name, /^[0-9a-f]{8}\.gitconfig$/);
  // the include names the managed file by its absolute path, which `~/` cannot reach
  const text = await readFile(h.file, 'utf8');
  assert.ok(text.includes(`path = ${join(configDir, 'git-identity', name)}`), text);
  assert.equal(await resolvedEmail(h.root, h.home, 'https://github.com/GMISWE/x'), company);
  assert.equal(existsSync(join(h.home, '.config')), false, 'the account\'s config directory was created');
  const after = await service.change(user, { body: { action: 'remove', id: status.rules[0].id }, verify },
    new AbortController().signal);
  assert.deepEqual(after.rules, []);
  assert.equal((await readFile(h.file, 'utf8')).trim(), '');
});
