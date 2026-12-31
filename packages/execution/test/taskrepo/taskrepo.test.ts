import { setEnv, tempDir } from '../gitops/helpers.ts';
import { test } from 'node:test';
import ts from 'typescript';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cloneRepo, git, gitStderr, names, runGit } from '../../src/taskrepo/index.ts';

test('TestNamesAreTheRepoDirectories', { timeout: 10_000 }, async (t) => {
  const dir = tempDir(t);
  for (const d of ['b', 'a', '.hidden']) {
    fs.mkdirSync(path.join(dir, d), { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, 'file'), '', { mode: 0o644 });
  assert.deepEqual(await names(dir), ['a', 'b'], 'Names');
  assert.deepEqual(await names(path.join(dir, 'none')), [], 'a missing directory');
});

test('a clone that fails late removes its own path, not the clone made since', async t => {
  const repos = path.join(tempDir(t), 'repos');
  const late = Promise.withResolvers<void>();
  const clone = (wait?: Promise<void>) => cloneRepo(repos, 'app', 'source', async (_, ...args) => {
    const target = args.at(-1)!;
    fs.mkdirSync(path.join(target, '.git'), { recursive: true });
    await wait;
    if (wait) { fs.rmSync(target, { recursive: true }); throw new Error('cut'); }
  });
  const first = clone(late.promise);
  await clone();
  late.resolve();
  await assert.rejects(first, /cut/);
  assert.deepEqual(fs.readdirSync(path.join(repos, 'app')), ['.git']);
});

const gitMissing = spawnSync('git', ['--version']).status !== 0;

test('TestGitIsHardened', { timeout: 60_000, skip: gitMissing && 'git not installed' }, async (t) => {
  const dir = tempDir(t);
  const run = (...args: string[]): void => {
    const r = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    });
    if (r.status !== 0) assert.fail(`git ${JSON.stringify(args)}: exit ${r.status}\n${r.stdout}${r.stderr}`);
  };
  const tracked = path.join(dir, 'file');
  run('init', '-q');
  fs.writeFileSync(tracked, 'one\n', { mode: 0o644 });
  run('add', 'file');
  run('commit', '-q', '-m', 'one');
  fs.writeFileSync(tracked, 'two\n', { mode: 0o644 });
  run('commit', '-q', '-am', 'two');
  const marks = tempDir(t);
  const planted = (name: string): { script: string; marker: string } => {
    const marker = path.join(marks, name + '-ran');
    const script = path.join(marks, name);
    fs.writeFileSync(script, '#!/bin/sh\ntouch ' + marker + '\n', { mode: 0o755 });
    return { script, marker };
  };
  const hook = planted('hook');
  fs.renameSync(hook.script, path.join(dir, '.git', 'hooks', 'reference-transaction'));
  const fsmonitor = planted('fsmonitor');
  run('config', 'core.fsmonitor', fsmonitor.script);
  const extDiff = planted('ext-diff');
  run('config', 'diff.external', extDiff.script);
  const sshCmd = planted('ssh');
  run('config', 'core.sshCommand', sshCmd.script);
  const fakeBin = tempDir(t);
  fs.writeFileSync(path.join(fakeBin, 'ssh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  setEnv(t, 'PATH', fakeBin + path.delimiter + (process.env.PATH ?? ''));
  setEnv(t, 'GIT_DIR', path.join(tempDir(t), 'elsewhere'));

  let out = '';
  let err: unknown = null;
  try {
    out = await git(dir, 'rev-parse', '--verify', 'HEAD');
  } catch (e) {
    err = e;
  }
  assert.ok(err === null && out.trim().length === 40, `the read in dir's own repository: ${JSON.stringify(out)} ${String(err)}`);
  await git(dir, 'update-ref', 'refs/heads/x', 'HEAD');
  const errs: string[] = [];
  if (fs.existsSync(hook.marker)) errs.push('a repo-local hook ran');
  await git(dir, 'status', '--porcelain').catch(() => '');
  if (fs.existsSync(fsmonitor.marker)) errs.push('a repo-local fsmonitor ran');
  await git(dir, 'diff', 'HEAD~1', 'HEAD').catch(() => '');
  if (fs.existsSync(extDiff.marker)) errs.push('a repo-local external diff ran');
  await git(dir, 'ls-remote', 'ssh://example.invalid/x').catch(() => '');
  if (fs.existsSync(sshCmd.marker)) errs.push('a repo-local ssh command ran');
  assert.deepEqual(errs, []);
  let failing: unknown = null;
  try {
    await git(dir, 'rev-parse', '--verify', 'no-such-ref');
  } catch (e) {
    failing = e;
  }
  assert.ok(
    failing instanceof Error && failing.message.includes('git rev-parse --verify no-such-ref: '),
    `a failing read names git and its refusal: ${String(failing)}`,
  );
});

const gitStartsAllowed = new Set([
  'packages/execution/src/taskrepo/taskrepo.ts run',
]);

function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  return true;
}

test('a canceled git takes its child processes with it', { timeout: 60_000, skip: gitMissing && 'git not installed' }, async t => {
  const dir = tempDir(t), held = path.join(dir, 'held'), script = path.join(dir, 'upload-pack');
  fs.writeFileSync(script, `#!/bin/sh\necho $$ > '${held}.new'\nmv '${held}.new' '${held}'\nsleep 20\n`, { mode: 0o755 });
  await runGit(dir, { error: gitStderr }, 'init', '-q');
  const stop = new AbortController();
  const fetching = runGit(dir, { signal: stop.signal, error: gitStderr }, 'fetch', `--upload-pack=${script}`, dir);
  fetching.catch(() => {});
  while (!fs.existsSync(held)) await new Promise(resolve => setTimeout(resolve, 20));
  const child = Number(fs.readFileSync(held, 'utf8')), at = Date.now();
  stop.abort();
  await assert.rejects(fetching);
  // Killed, it keeps its pid until init reaps it.
  while (alive(child) && Date.now() - at < 4_000) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(Date.now() - at < 4_000, `the canceled fetch or its child took ${Date.now() - at} ms`);
});

test('TestEveryGitCallGoesThroughCommand', { timeout: 60_000 }, () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const roots = [
    'packages/execution/src', 'apps/pf/src', 'packages/session/src',
    'packages/host/src/verbs', 'packages/workspace/src/service',
    'packages/identity/src/token', 'packages/memory/src/service', 'packages/messaging/src/mailbox', 'packages/messaging/src/verbs',
    'packages/workitem/src/jobs', 'packages/workitem/src/verbs',
    'packages/hub/src/cells', 'packages/hub/src/engine', 'packages/hub/src/pendingwrites', 'packages/hub/src/verbs',
  ];
  const files: string[] = [];
  const walk = (dir: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p === path.join(repoRoot, 'packages/session/src/pi-extensions')) continue;
        if (e.name !== 'testdata' && e.name !== 'node_modules') walk(p);
      } else if (/\.(ts|mts|mjs|js)$/.test(e.name) && !/\.test\.[mc]?[tj]s$/.test(e.name)) {
        files.push(p);
      }
    }
  };
  for (const r of roots) walk(path.join(repoRoot, r));
  assert.ok(files.length > 0, 'no TS source under the engine packages');
  const isGit = (v: string): boolean => v === 'git' || v.endsWith('/git');
  const starters = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']);
  const hits = new Map<string, number>();
  const bypasses: string[] = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const named = new Map<string, string>();
    const namespaces = new Set<string>();
    const gitConsts = new Set<string>();
    for (const st of src.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && /^(node:)?child_process$/.test(st.moduleSpecifier.text)) {
        const b = st.importClause?.namedBindings;
        if (b && ts.isNamedImports(b)) {
          for (const el of b.elements) {
            const orig = (el.propertyName ?? el.name).text;
            if (starters.has(orig)) named.set(el.name.text, orig);
          }
        } else if (b && ts.isNamespaceImport(b)) {
          namespaces.add(b.name.text);
        }
        if (st.importClause?.name) namespaces.add(st.importClause.name.text);
      }
      if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && ts.isStringLiteralLike(d.initializer) && isGit(d.initializer.text)) gitConsts.add(d.name.text);
        }
      }
    }
    if (named.size === 0 && namespaces.size === 0) continue;
    const enclosing = (n: ts.Node): string => {
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
        if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name && ts.isIdentifier(p.name)) return p.name.text;
      }
      return '<top>';
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const f = n.expression;
        const isStart =
          (ts.isIdentifier(f) && named.has(f.text)) ||
          (ts.isPropertyAccessExpression(f) && ts.isIdentifier(f.expression) && namespaces.has(f.expression.text) && starters.has(f.name.text));
        if (isStart && n.arguments.length > 0) {
          const key = rel + ' ' + enclosing(n);
          let startsGit = false;
          const scan = (m: ts.Node): void => {
            if (startsGit) return;
            if (ts.isStringLiteralLike(m) && isGit(m.text)) startsGit = true;
            else if (ts.isIdentifier(m) && gitConsts.has(m.text)) startsGit = true;
            else ts.forEachChild(m, scan);
          };
          scan(n.arguments[0]!);
          if (gitStartsAllowed.has(key)) {
            hits.set(key, (hits.get(key) ?? 0) + 1);
          } else if (startsGit) {
            bypasses.push(`${rel}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} (${enclosing(n)})`);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  bypasses.sort();
  const errs: string[] = [];
  if (bypasses.length > 0) errs.push('git started outside taskrepo.command:\n  ' + bypasses.join('\n  '));
  for (const key of gitStartsAllowed) {
    if ((hits.get(key) ?? 0) !== 1) errs.push(`allowlist row ${JSON.stringify(key)} met ${hits.get(key) ?? 0} times, want exactly 1`);
  }
  assert.deepEqual(errs, []);
});
