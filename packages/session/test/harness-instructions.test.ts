import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { agyInstructionsLocation, agyInstructionsPath, createHarnessInstructions } from '../src/harness-instructions.ts';
import { PfError } from '@polyforge/kernel';

const status = (expected: number) => (error: unknown) => error instanceof PfError && error.httpStatus === expected;

/** A HOME of the test's own: the files are `<home>/.claude/AGENTS.md` (with the `CLAUDE.md` that imports it) and `<home>/.pi/agent/<name>`. */
async function isolated(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-instructions-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([home, state, workspace].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const claudeDir = join(home, '.claude');
  const piDir = join(home, '.pi', 'agent');
  return { root, home, state, workspace, claudeDir, piDir, claudeFile: join(claudeDir, 'AGENTS.md'), claudeMd: join(claudeDir, 'CLAUDE.md'), piFile: join(piDir, 'AGENTS.md') };
}

test('each Harness reads and writes its own file; a missing one reads blank and the first save creates it 0600', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessInstructions();
  const blank = service.read();
  assert.deepEqual(blank.claude, { file: '~/.claude/AGENTS.md', exists: false, content: '', version: blank.claude.version });
  assert.deepEqual(blank.pi, { file: '~/.pi/agent/AGENTS.md', exists: false, content: '', version: blank.pi.version });

  const afterClaude = service.write({ harness: 'claude', content: '# Claude 的规则\n', version: blank.claude.version });
  assert.equal(await readFile(fx.claudeFile, 'utf8'), '# Claude 的规则\n');
  assert.equal((await stat(fx.claudeFile)).mode & 0o777, 0o600);
  assert.equal((await stat(fx.claudeDir)).mode & 0o777, 0o700);
  assert.equal(afterClaude.claude.exists, true);
  assert.equal(afterClaude.claude.content, '# Claude 的规则\n');
  assert.notEqual(afterClaude.claude.version, blank.claude.version);
  // Pi's side is untouched by a Claude save, and the other way round.
  await assert.rejects(lstat(fx.piFile));
  assert.deepEqual(afterClaude.pi, blank.pi);

  const afterPi = service.write({ harness: 'pi', content: 'Pi rules', version: blank.pi.version });
  assert.equal(await readFile(fx.piFile, 'utf8'), 'Pi rules');
  assert.equal((await stat(fx.piFile)).mode & 0o777, 0o600);
  assert.equal(await readFile(fx.claudeFile, 'utf8'), '# Claude 的规则\n');
  assert.equal(afterPi.pi.content, 'Pi rules');
  assert.deepEqual(afterPi.claude, afterClaude.claude);
  // No temporary file is left beside either.
  assert.deepEqual((await readdir(fx.claudeDir)).sort(), ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(await readdir(fx.piDir), ['AGENTS.md']);
});

test('Pi edits the one file Pi reads in its agent directory, in Pi\'s own order', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.piDir, { recursive: true });
  const service = createHarnessInstructions();
  // Only a CLAUDE.md: Pi reads it, so the tab edits it (a new AGENTS.md would hide it from Pi).
  await writeFile(join(fx.piDir, 'CLAUDE.md'), 'from claude.md');
  assert.deepEqual([service.read().pi.file, service.read().pi.content], ['~/.pi/agent/CLAUDE.md', 'from claude.md']);
  service.write({ harness: 'pi', content: 'edited', version: service.read().pi.version });
  assert.equal(await readFile(join(fx.piDir, 'CLAUDE.md'), 'utf8'), 'edited');
  assert.deepEqual((await readdir(fx.piDir)).sort(), ['CLAUDE.md']);
  // A directory named AGENTS.md is not a file Pi reads: skipped like Pi skips it.
  await mkdir(join(fx.piDir, 'AGENTS.md'));
  assert.equal(service.read().pi.file, '~/.pi/agent/CLAUDE.md');
  await rm(join(fx.piDir, 'AGENTS.md'), { recursive: true });
  await writeFile(join(fx.piDir, 'AGENTS.md'), 'from agents.md');
  assert.equal(service.read().pi.file, '~/.pi/agent/AGENTS.md');
  // AGENTS.override.md comes first.
  await writeFile(join(fx.piDir, 'AGENTS.override.md'), 'override');
  assert.deepEqual([service.read().pi.file, service.read().pi.content], ['~/.pi/agent/AGENTS.override.md', 'override']);
});

test('a save carrying a stale version is refused and overwrites nothing; so is one racing a change of the file Pi reads', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessInstructions();
  const first = service.read();
  service.write({ harness: 'claude', content: 'v1', version: first.claude.version });
  const read = service.read();
  // Edited elsewhere (a terminal, another window) after the page read it.
  await writeFile(fx.claudeFile, 'edited elsewhere');
  assert.throws(() => service.write({ harness: 'claude', content: 'from the page', version: read.claude.version }),
    (error: unknown) => status(409)(error) && /别处/.test((error as Error).message));
  assert.equal(await readFile(fx.claudeFile, 'utf8'), 'edited elsewhere');
  // Created elsewhere while the page showed it missing.
  await mkdir(fx.piDir, { recursive: true });
  await writeFile(fx.piFile, 'created elsewhere');
  assert.throws(() => service.write({ harness: 'pi', content: 'x', version: first.pi.version }), status(409));
  assert.equal(await readFile(fx.piFile, 'utf8'), 'created elsewhere');
  // An AGENTS.override.md appearing changes which file Pi reads: the old one stops being it.
  const pi = service.read().pi;
  await writeFile(join(fx.piDir, 'AGENTS.override.md'), 'created elsewhere');
  assert.throws(() => service.write({ harness: 'pi', content: 'x', version: pi.version }), status(409));
  assert.equal(await readFile(fx.piFile, 'utf8'), 'created elsewhere');
});

test('a save keeps the file\'s permission bits and writes through a symlink, which stays', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  const target = join(fx.root, 'dotfiles-AGENTS.md');
  await writeFile(target, 'old');
  await chmod(target, 0o640);
  await symlink(target, fx.claudeFile);
  const service = createHarnessInstructions();
  const read = service.read();
  assert.equal(read.claude.content, 'old');
  service.write({ harness: 'claude', content: 'new', version: read.claude.version });
  assert.ok((await lstat(fx.claudeFile)).isSymbolicLink());
  assert.equal(await readFile(target, 'utf8'), 'new');
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.deepEqual((await readdir(fx.root)).filter(name => name.includes('AGENTS')), ['dotfiles-AGENTS.md']);
});

const saveClaude = (service: ReturnType<typeof createHarnessInstructions>, content: string) =>
  service.write({ harness: 'claude', content, version: service.read().claude.version }).claude;

test('a Claude Code save makes CLAUDE.md import AGENTS.md once and changes nothing else in it', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  const service = createHarnessInstructions();
  // Without a CLAUDE.md the save creates it, private, holding only the import.
  saveClaude(service, 'v1');
  assert.equal(await readFile(fx.claudeMd, 'utf8'), '@AGENTS.md\n');
  assert.equal((await stat(fx.claudeMd)).mode & 0o777, 0o600);
  for (const [before, after] of [
    ['', '@AGENTS.md\n'],
    ['规则甲', '规则甲\n\n@AGENTS.md\n'],
    ['规则甲\r\n', '规则甲\r\n\n@AGENTS.md\n'],
    ['规则甲\n\n', '规则甲\n\n@AGENTS.md\n'],
    ['规则甲\r\n\r\n', '规则甲\r\n\r\n@AGENTS.md\n'],
    ['\uFEFF规则甲\n', '\uFEFF规则甲\n\n@AGENTS.md\n'],
    // Claude Code expands no import inside an HTML block, which only a blank line ends.
    ['<rules>\n- 用中文\n</rules>\n', '<rules>\n- 用中文\n</rules>\n\n@AGENTS.md\n'],
    ['见 @AGENTS.md 的说明\n', '见 @AGENTS.md 的说明\n\n@AGENTS.md\n'],
    ['规则甲\n  @AGENTS.md \r\n规则乙', '规则甲\n  @AGENTS.md \r\n规则乙'],
    ['@./AGENTS.md', '@./AGENTS.md'],
    ['@~/.claude/AGENTS.md\n', '@~/.claude/AGENTS.md\n'],
  ] as const) {
    await writeFile(fx.claudeMd, before);
    await chmod(fx.claudeMd, 0o640);
    for (const content of ['first', 'second']) {
      saveClaude(service, content);
      assert.equal(await readFile(fx.claudeMd, 'utf8'), after, JSON.stringify(before));
      assert.equal(await readFile(fx.claudeFile, 'utf8'), content);
    }
    assert.equal((await stat(fx.claudeMd)).mode & 0o777, 0o640);
  }
  assert.deepEqual((await readdir(fx.claudeDir)).sort(), ['AGENTS.md', 'CLAUDE.md']);
});

for (const [link, file] of [['CLAUDE.md', 'AGENTS.md'], ['AGENTS.md', 'CLAUDE.md']] as const) {
  test(`${link} linked to ${file} is one file: a save adds no import to it`, { timeout: 30_000 }, async t => {
    const fx = await isolated(t);
    await mkdir(fx.claudeDir, { recursive: true });
    await writeFile(join(fx.claudeDir, file), '规则甲\n');
    await symlink(file, join(fx.claudeDir, link));
    const service = createHarnessInstructions();
    assert.equal(service.read().claude.content, '规则甲\n');
    assert.equal('claudeMdRules' in service.read().claude, false);
    for (const content of ['first', 'second']) {
      saveClaude(service, content);
      assert.equal(await readFile(join(fx.claudeDir, file), 'utf8'), content);
      assert.ok((await lstat(join(fx.claudeDir, link))).isSymbolicLink());
    }
  });
}

test('a CLAUDE.md linked to another directory imports AGENTS.md by its path under ~, where @AGENTS.md would miss it', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const dotfiles = join(fx.root, 'dotfiles');
  await Promise.all([fx.claudeDir, dotfiles].map(path => mkdir(path, { recursive: true })));
  const target = join(dotfiles, 'CLAUDE.md');
  await symlink(target, fx.claudeMd);
  const service = createHarnessInstructions();
  for (const [before, after] of [
    ['规则甲', '规则甲\n\n@~/.claude/AGENTS.md\n'],
    ['@AGENTS.md\n@./AGENTS.md\n', '@AGENTS.md\n@./AGENTS.md\n\n@~/.claude/AGENTS.md\n'],
    ['@~/.claude/AGENTS.md\n', '@~/.claude/AGENTS.md\n'],
  ] as const) {
    await rm(fx.claudeFile, { force: true });
    await writeFile(target, before);
    for (const content of ['first', 'second']) {
      saveClaude(service, content);
      assert.equal(await readFile(target, 'utf8'), after, JSON.stringify(before));
      assert.equal(await readFile(fx.claudeFile, 'utf8'), content);
    }
    assert.ok((await lstat(fx.claudeMd)).isSymbolicLink());
  }
});

test('links that leave AGENTS.md beside CLAUDE.md keep the plain import', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const dotfiles = join(fx.root, 'dotfiles');
  await mkdir(dotfiles);
  const service = createHarnessInstructions();
  // The whole directory is a link.
  await symlink(dotfiles, fx.claudeDir);
  await writeFile(join(dotfiles, 'CLAUDE.md'), '规则甲\n');
  for (const content of ['first', 'second']) {
    saveClaude(service, content);
    assert.equal(await readFile(join(dotfiles, 'CLAUDE.md'), 'utf8'), '规则甲\n\n@AGENTS.md\n');
  }
  // Each file is a link into one directory.
  await rm(fx.claudeDir);
  await mkdir(fx.claudeDir);
  for (const name of ['AGENTS.md', 'CLAUDE.md']) await symlink(join(dotfiles, name), join(fx.claudeDir, name));
  saveClaude(service, 'third');
  assert.equal(await readFile(join(dotfiles, 'CLAUDE.md'), 'utf8'), '规则甲\n\n@AGENTS.md\n');
  assert.equal(await readFile(join(dotfiles, 'AGENTS.md'), 'utf8'), 'third');
});

test('a CLAUDE.md that cannot take the import fails the save before AGENTS.md changes; the same version saves once it is repaired', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  await writeFile(fx.claudeFile, 'old');
  const service = createHarnessInstructions();
  const { version } = service.read().claude;
  const save = () => service.write({ harness: 'claude', content: 'new', version });
  // The temporary file's name beside this one would be too long, so it reads but cannot be replaced, even by root.
  const unwritable = join(fx.root, 'x'.repeat(255));
  await writeFile(unwritable, '规则甲');
  for (const [reason, arrange] of [
    [/不是普通文件/, () => mkdir(fx.claudeMd)],
    [/不是 UTF-8/, () => writeFile(fx.claudeMd, Buffer.from([0xff, 0xfe, 0x41]))],
    [/无法写入/, () => symlink(unwritable, fx.claudeMd)],
  ] as const) {
    await arrange();
    assert.throws(save, (error: unknown) => status(409)(error) &&
      (error as Error).message.includes('~/.claude/CLAUDE.md') && reason.test((error as Error).message));
    assert.equal(await readFile(fx.claudeFile, 'utf8'), 'old');
    assert.equal(service.read().claude.version, version);
    if (String(reason).includes('UTF-8')) assert.deepEqual(await readFile(fx.claudeMd), Buffer.from([0xff, 0xfe, 0x41]));
    await rm(fx.claudeMd, { recursive: true });
  }
  assert.equal(await readFile(unwritable, 'utf8'), '规则甲');
  // Edited elsewhere between the read and the replacement: that edit stays.
  let checks = 0;
  assert.throws(() => service.write({ harness: 'claude', content: 'new', version }, () => {
    if (++checks === 2) writeFileSync(fx.claudeMd, 'edited elsewhere');
  }), (error: unknown) => status(409)(error) && /CLAUDE\.md 已在别处修改/.test((error as Error).message));
  assert.equal(await readFile(fx.claudeMd, 'utf8'), 'edited elsewhere');
  assert.equal(await readFile(fx.claudeFile, 'utf8'), 'old');
  assert.equal(save().claude.content, 'new');
  assert.equal(await readFile(fx.claudeMd, 'utf8'), 'edited elsewhere\n\n@AGENTS.md\n');
});

test('the read says when CLAUDE.md holds rules of its own beside the import', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  const service = createHarnessInstructions();
  assert.equal(service.read().claude.claudeMdRules, undefined);
  for (const [text, rules] of [['', undefined], ['\n@AGENTS.md\n\n', undefined], ['规则甲\n', true], ['规则甲\n@AGENTS.md\n', true]] as const) {
    await writeFile(fx.claudeMd, text);
    assert.equal(service.read().claude.claudeMdRules, rules, JSON.stringify(text));
  }
  assert.equal(saveClaude(service, 'x').claudeMdRules, true);
});

test('what cannot be edited here is said and left alone; a malformed save is refused', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  const service = createHarnessInstructions();
  const version = service.read().claude.version;
  for (const body of [{ harness: 'codex', content: '', version }, { harness: 'claude', content: 1, version },
    { harness: 'claude', content: 'x' }, { harness: 'claude', content: 'x', version, extra: 1 }, { harness: 'claude', content: 'a\0b', version },
    { harness: 'claude', content: 'x'.repeat(256 * 1024 + 1), version }]) {
    assert.throws(() => service.write(body), status(400), JSON.stringify(body).slice(0, 80));
  }
  await assert.rejects(lstat(fx.claudeFile));
  await assert.rejects(lstat(fx.claudeMd));
  // Too large or not UTF-8: the page shows why and nothing overwrites it.
  await writeFile(fx.claudeFile, Buffer.from([0xff, 0xfe, 0x41]));
  const broken = service.read().claude;
  assert.equal(typeof broken.error, 'string');
  assert.equal(broken.content, '');
  assert.throws(() => service.write({ harness: 'claude', content: 'x', version: broken.version }), status(409));
  assert.deepEqual(await readFile(fx.claudeFile), Buffer.from([0xff, 0xfe, 0x41]));
  await writeFile(fx.claudeFile, 'x'.repeat(256 * 1024 + 1));
  assert.match(service.read().claude.error ?? '', /256 KiB/);
});

test('Antigravity instructions live at ~/.gemini/AGENTS.md and are read and written like the others', async t => {
  const fx = await isolated(t);
  assert.equal(agyInstructionsLocation.shown, '~/.gemini/AGENTS.md');
  assert.equal(agyInstructionsPath(fx.home), join(fx.home, '.gemini', 'AGENTS.md'));
  await assert.rejects(lstat(join(fx.home, '.gemini')), { code: 'ENOENT' });
  const service = createHarnessInstructions();
  const read = service.read();
  assert.deepEqual(serviceKeys(read), ['antigravity', 'claude', 'pi']);
  assert.equal(read.antigravity.file, '~/.gemini/AGENTS.md');
  const saved = service.write({ harness: 'antigravity', content: '# Antigravity rules\n', version: read.antigravity.version });
  assert.equal(saved.antigravity.content, '# Antigravity rules\n');
  assert.equal(await readFile(agyInstructionsPath(fx.home), 'utf8'), '# Antigravity rules\n');
});

function serviceKeys(value: object) { return Object.keys(value).sort(); }
