import { git as readGit } from '../taskrepo/index.ts';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { TICKET_ACTIONS } from '@polyforge/contract';
import { CapabilitiesFile, ERROR_CODES, parseCapabilities, type Capability } from '@polyforge/contract/host';
import { CapabilityCheckTimeoutMs, CheckEnvAllowlist, runCheck } from '@polyforge/hub/host';
import { PfError } from '@polyforge/kernel';
import type { InlineAction } from '@polyforge/workflow/host';
import { capsuleDir } from '../guard/index.ts';
import { doc, planDeclarations, goScope, matches, sourceTests, suites, text, type Scope } from './scope.ts';
import { dockerPath, selfMounts, type SelfMounts } from './mounts.ts';
import { auditEnabled, frozenLane, type Repo } from './snapshot.ts';
import type { ToolInputs, ToolOptions } from './index.ts';

type Options = ToolInputs['/step/plan'];
export type PlanCommand = {
  name: string; repo: string; cwd: string; argv: string[]; heavy: boolean; exclusive?: true; timeout?: string;
  phase: 'setup' | 'fast' | 'full' | 'scoped' | 'supplement'; group?: string; requiresEnv?: string[]; requiresCmd?: string[];
};
const declaration = '.polyforge/verify-scope.conf';
function analyzer(root: string) {
  const stacks = Object.entries({ npm: ['package.json'], go: ['go.mod'], python: ['pyproject.toml', 'requirements.txt'], rust: ['Cargo.toml'] })
    .filter(([, files]) => files.some(f => existsSync(join(root, f))));
  return stacks.length === 1 ? stacks[0][0] : 'none';
}
function forced(stack: string, file: string) {
  const triggers: Record<string, RegExp> = { go: /^go\.(mod|sum|work|work\.sum)$/, npm: /^(package(-lock)?\.json|npm-shrinkwrap\.json|tsconfig.*\.json|yarn\.lock|pnpm-(lock|workspace)\.yaml)$/,
    python: /^(pyproject\.toml|requirements.*\.txt|setup\.py|setup\.cfg|pytest\.ini|tox\.ini|conftest\.py)$/, rust: /^(Cargo\.(lock|toml)|build\.rs|rust-toolchain.*)$/ };
  return triggers[stack]?.test(file) ?? false;
}
function packageManager(root: string) {
  const has = (file: string) => existsSync(join(root, file));
  const pm = has('package-lock.json') ? undefined : has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : undefined;
  return pm ? { pm, install: `${pm} install --frozen-lockfile`, tsc: `${pm} tsc` } : { pm: 'npm', install: 'npm ci', tsc: 'node_modules/.bin/tsc' };
}
type Deferred = { name: string; repo: string; missing: string[] };
function capabilityHost(repo: Repo) {
  let declared: Map<string, Capability> | null | undefined;
  const env: Record<string, string> = {};
  for (const name of CheckEnvAllowlist) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const probes = new Map<string, Promise<boolean>>();
  return {
    declared() {
      if (declared === undefined) {
        const raw = text(repo.dir, CapabilitiesFile);
        try { declared = raw ? new Map(parseCapabilities(raw).map(c => [c.id, c])) : null; }
        catch { declared = null; }
      }
      return declared;
    },
    probe(cap: Capability) {
      let result = probes.get(cap.id);
      if (!result) {
        result = runCheck(cap.check, repo.dir, env, CapabilityCheckTimeoutMs).then(a => a.code === 0);
        probes.set(cap.id, result);
      }
      return result;
    },
  };
}
async function analyze(s: Scope, repo: Repo, tier: Options['tier'], audit: boolean, allFiles: string[], capabilities: ReturnType<typeof capabilityHost>, mounts: SelfMounts) {
  const { root, files, stack, conf, diagnostics, paths } = s;
  const commands: PlanCommand[] = [];
  const hostCommands = new Set<PlanCommand>();
  const deferred: Deferred[] = [];
  const counts = { setup: 0, fast: 0, full: 0, scoped: 0, supplement: 0 };
  function add(phase: PlanCommand['phase'], script: string, id?: string, onHost = false) {
    const name = id || `${phase}-${++counts[phase]}`;
    if (commands.some(c => c.name === name)) throw new Error(`Duplicate check: ${name}`);
    if (name === 'audit') {
      commands.push({ name, repo: repo.name, cwd: root, phase, argv: ['sh', '-c', script], heavy: false });
      return;
    }
    const fields = (key: string) => conf.all(key).filter(v => v.startsWith(name + '|')).flatMap(v => v.slice(name.length + 1).split(','));
    const group = conf.all('group').find(v => v.split('|')[1] === name)?.split('|')[0];
    const command: PlanCommand = { name, repo: repo.name, cwd: root, phase, argv: ['sh', '-c', script], heavy: conf.all('heavy').includes(name),
      ...(conf.all('exclusive').includes(name) && { exclusive: true as const }), timeout: fields('check_timeout')[0], requiresEnv: fields('check_requires_env'), requiresCmd: fields('check_requires_cmd'), group };
    commands.push(command);
    if (onHost || conf.all('host').includes(name)) hostCommands.add(command);
  }
  const configured = { fast: [] as [string, string?][], full: [] as [string, string?][] };
  const scoped: [string, string?, boolean?][] = [];
  const releases = new Set<string>();
  for (const [key, value] of conf.lines) {
    if (key !== 'release_check') continue;
    const m = /^([\w.-]+)\|([^|]+)\|(.+)$/.exec(value);
    if (m && !m[2].split(',').some(g => !g)) releases.add(m[1]);
  }
  const declaredCaps = capabilities.declared();
  const checkCaps = new Map<string, string[]>();
  for (const [key, value] of conf.lines) {
    let bad = !value;
    if (key === 'fast_gate' && value) configured.fast.push([value]);
    if (key === 'full_command' && value) configured.full.push([value]);
    if (key === 'check') {
      const m = /^([\w.-]+)\|(fast|full)\|(.+)$/.exec(value);
      if (m) configured[m[2] as 'fast' | 'full'].push([m[3], m[1]]);
      else bad = true;
    }
    if (key === 'scoped_command' || key === 'release_check') {
      const m = (key === 'release_check' ? /^([\w.-]+)\|([^|]+)\|(.+)$/ : /^()([^|]+)\|(.+)$/).exec(value);
      if (!m || m[2].split(',').some(g => !g)) bad = true;
      else if (paths.some(p => m[2].split(',').some(g => matches(g, p)))) scoped.push([key === 'scoped_command' ? m[3].replace(/\$PF_CHANGE_BASE\b/g, repo.base) : m[3], m[1], key === 'release_check']);
    }
    if (key === 'check_capability') {
      const m = /^([\w.-]+)\|(.+)$/.exec(value);
      const ids = m ? m[2].split(',') : [];
      if (!m || !releases.has(m[1]) || checkCaps.has(m[1]) || !declaredCaps || !ids.every(id => declaredCaps.has(id))) bad = true;
      else checkCaps.set(m[1], ids);
    }
    if (bad) { diagnostics.push(`invalid declaration: ${key}`); s.full = true; }
  }
  if (tier === 'full' && paths.some(p => p === declaration || conf.all('forced_full').some(g => matches(g, p) || matches(g, basename(p))))) s.full = true;
  if (paths.some(p => forced(stack, p))) { diagnostics.push(`${stack} configuration changed`); s.full = true; }
  if (stack === 'none' || !['python', 'npm', 'go', 'rust'].includes(stack)) { diagnostics.push('no analyzer'); s.full = true; }
  const scripts: Record<string, string> = {};
  if (stack === 'npm') {
    try { Object.assign(scripts, JSON.parse(text(root, 'package.json') || '{}').scripts); }
    catch { diagnostics.push('invalid package.json'); s.full = true; }
  }
  const { pm, install, tsc } = packageManager(root);
  const extra = ['npm', 'rust', 'python'].includes(stack) ? suites(s, scripts) : undefined;
  const narrowed = stack === 'go' ? goScope(s) : sourceTests(s);
  if (configured.fast.length) for (const [cmd, id] of configured.fast) add('fast', cmd, id);
  else if (stack === 'go') for (const cmd of ['GOWORK=off go build ./...', 'GOWORK=off go vet ./...', 'test -z "$(gofmt -l .)"']) add('fast', cmd);
  else if (stack === 'python') add('fast', 'python -m compileall -q -x "/\\.?venv/" .');
  else if (stack === 'rust') add('fast', 'cargo build --all-targets');
  else if (stack === 'npm') {
    if (!existsSync(join(root, 'node_modules'))) add('setup', install);
    if (scripts.lint) add('fast', `${pm} run lint`);
    if (files.includes('tsconfig.json')) add('fast', `${tsc} --noEmit`);
    if (scripts.test) add('fast', `${pm} test`);
  }
  if (tier !== 'fast') {
    if (!s.full && tier !== 'full') {
      for (const c of narrowed) add('scoped', c);
      if (extra) for (const c of extra.commands(extra.selected, true)) add('scoped', c);
      for (const [cmd, id, onHost] of scoped) {
        const required = onHost && id ? checkCaps.get(id) : undefined;
        if (required?.length && declaredCaps) {
          const missing: string[] = [];
          for (const capId of required) if (!await capabilities.probe(declaredCaps.get(capId)!)) missing.push(capId);
          if (missing.length) { deferred.push({ name: id!, repo: repo.name, missing }); continue; }
        }
        add('scoped', cmd, id, onHost);
      }
    } else {
      const selected: string[] = [];
      if (!s.full && extra?.smoke.length && paths.length) {
        const names = paths.every(doc) ? extra.smoke : [...extra.smoke, ...extra.selected];
        selected.push(...extra.commands([...new Set(names)].sort(), false));
      }
      if (configured.full.length) {
        const runner = conf.one('e2e_runner')?.replace(/\s+--$/, '');
        for (const [cmd, id] of configured.full) {
          if (selected.length === 1 && cmd === runner) add('full', selected[0], id);
          else add('full', cmd, id);
        }
      } else if (stack === 'go') add('full', 'GOWORK=off go test -count=1 ./...');
      else if (stack === 'python') add('full', 'pytest');
      else if (stack === 'rust') add('full', 'cargo test');
      else if (selected.length) for (const cmd of selected) add('full', cmd);
      else if (stack === 'npm' && extra) {
        const refs = new Set<string>();
        for (const [name, cmd] of Object.entries(scripts).sort()) {
          const hits = extra.all.filter(f => cmd.includes(f));
          if (!hits.length) continue;
          if (!['lint', 'test'].includes(name) || configured.fast.length) add('full', `${pm} run ${name}`);
          for (const f of hits) refs.add(f);
        }
        for (const c of extra.commands(extra.all.filter(f => !refs.has(f)), false)) add('full', c);
      }
      const surfaces = allFiles.includes('go.mod') ? ['--go'] : [];
      const trees = new Set(allFiles.filter(f => /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(f)).map(dirname));
      for (const dir of [...trees].sort()) surfaces.push(`--npm '${dir.replaceAll("'", "'\\''")}'`);
      if (audit && stack !== 'none' && surfaces.length && existsSync(join(repo.dir, 'tools/audit-deps'))) {
        if (conf.one('audit_prod_level')) surfaces.push('--npm-prod-level ' + conf.one('audit_prod_level'));
        const top = relative(root, repo.dir);
        if (top) surfaces.push(`--ledger '${top}/.polyforge/audit-exemptions.conf'`);
        add('full', `sh ${join(top, 'tools/audit-deps')} ${surfaces.join(' ')}`, 'audit');
      }
    }
  }
  const container = commands.filter(c => !hostCommands.has(c));
  if (container.length && allFiles.includes('.polyforge/Dockerfile.verify')) {
    const tag = `pf-verify-${repo.name.toLowerCase()}`;
    const workdir = join('/repo', relative(repo.dir, root));
    try {
      const source = await dockerPath(repo.dir, mounts);
      for (const cmd of container) cmd.argv = ['docker', 'run', '--rm', '-v', `${source}:/repo`, '-w', workdir, tag, ...cmd.argv];
      commands.unshift({ name: 'build', repo: repo.name, cwd: root, heavy: true, phase: 'fast', argv: ['docker', 'build', '-f', '.polyforge/Dockerfile.verify', '-t', tag, '.'] });
    } catch (error) {
      const reason = `cannot mount ${repo.dir} into the verification container: ${(error as Error).message.trim()}`;
      for (const cmd of container) cmd.argv = ['sh', '-c', 'printf "%s\\n" "$1" >&2; exit 1', 'sh', reason];
    }
  }
  return { commands, uncovered: extra?.uncovered ?? [], deferred, configured: configured.fast.length > 0 || configured.full.length > 0 };
}
function supplement(repos: Repo[], dir: string, only?: string): PlanCommand[] {
  const raw = text(dir, 'artifacts/build/change-analysis.json');
  if (!raw) return [];
  const analysis = JSON.parse(raw);
  const tests = analysis.tests ?? [];
  const limit = analysis.supplement_limit ?? 10;
  if (!Array.isArray(tests) || !Number.isInteger(limit) || limit < 1 || tests.length > limit) throw new Error('Invalid tests or supplement limit exceeded');
  const result: PlanCommand[] = [];
  const names = new Set<string>();
  for (const [i, test] of tests.entries()) {
    const repo = repos.find(r => r.name === test.repo);
    const name = test.id ?? `a${i + 1}`;
    const strings = (v: unknown) => typeof v === 'string' && v.trim().length;
    const hasFile = test.file !== undefined;
    const hasMarker = test.marker !== undefined;
    if (
      !repo || !strings(name) || names.has(name) || !strings(test.why)
      || (hasFile && !strings(test.file)) || (hasMarker && (!hasFile || !strings(test.marker)))
      || !Array.isArray(test.argv) || !strings(test.argv[0]) || !test.argv.every((a: unknown) => typeof a === 'string')
    ) throw new Error(`Invalid supplement ${name}`);
    names.add(name);
    const cwd = resolve(repo.dir, test.cwd ?? '.');
    if (relative(repo.dir, cwd).startsWith('..') || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`Invalid supplement cwd in ${name}`);
    }
    if (hasFile) {
      const filePath = resolve(repo.dir, test.file);
      if (relative(repo.dir, filePath).startsWith('..') || !existsSync(filePath) || !statSync(filePath).isFile()) {
        throw new Error(`Missing test file ${test.file}`);
      }
      if (hasMarker && !text(repo.dir, test.file).includes(test.marker)) {
        throw new Error(`Missing test marker in ${test.file}`);
      }
    }
    if (!only || only === test.repo) result.push({ name, repo: repo.name, phase: 'supplement', argv: test.argv, cwd, heavy: false });
  }
  return result;
}
export async function plan(repos: Repo[], dir: string, options: Options, audit = true, mounts = selfMounts) {
  const { tier = 'light', repo: only, checkCarries } = options;
  if (!['light', 'full', 'fast'].includes(tier)) throw new Error('Unknown tier');
  if (only && !repos.some(r => r.name === only)) throw new Error(`Unknown repository: ${only}`);
  const commands: PlanCommand[] = [];
  const diagnostics: string[] = [];
  const uncovered: Record<string, string[]> = {};
  const deferred: Deferred[] = [];
  const analyzed: { name: string; configured: boolean; noAnalyzer: boolean }[] = [];
  for (const repo of repos) {
    if (only && only !== repo.name) continue;
    const capabilities = capabilityHost(repo);
    const git = async (...args: string[]) => (await readGit(repo.dir, ...args)).split('\0').filter(Boolean);
    const files = await git('ls-files', '-z', '--cached', '--others', '--exclude-standard');
    let paths: string[];
    let full = false;
    try { paths = await git('diff', '--name-only', '-z', '--no-renames', repo.base, 'HEAD'); }
    catch { full = true; diagnostics.push('cannot resolve diff base'); paths = files; }
    if (!paths.length && !only && !checkCarries && tier === 'light') continue;
    const roots = ['', ...files.filter(f => f.endsWith('/' + declaration)).map(f => f.slice(0, -declaration.length))];
    let configured = false;
    let noAnalyzer = false;
    for (const prefix of roots) {
      const root = resolve(repo.dir, prefix);
      const { conf, full: invalid } = planDeclarations(text(root, declaration), diagnostics);
      const stack = conf.one('stack') || analyzer(root);
      const excludes = conf.all('exclude');
      const local = (items: string[]) => items.filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length))
        .filter(f => !excludes.some(g => matches(g, f) || matches(g, basename(f))) && !/(^|\/)(node_modules|vendor)\//.test(f));
      const scope = { root, conf, stack, paths: local(paths), files: local(files).filter(f => !/(^|\/)testdata\//.test(f)), full: full || invalid, diagnostics };
      if (prefix && !scope.paths.length && !checkCarries && tier !== 'full') continue;
      const allFiles = files.filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length)).filter(f => !/(^|\/)node_modules\//.test(f));
      const beforeDiag = diagnostics.length;
      const report = await analyze(scope, repo, tier, audit, allFiles, capabilities, mounts);
      if (report.configured) configured = true;
      if (diagnostics.slice(beforeDiag).includes('no analyzer')) noAnalyzer = true;
      commands.push(...report.commands);
      deferred.push(...report.deferred);
      uncovered[repo.name + (prefix ? '/' + prefix.slice(0, -1) : '')] = report.uncovered;
    }
    analyzed.push({ name: repo.name, configured, noAnalyzer });
  }
  if (checkCarries && diagnostics.some(d => /carries|suite_glob|e2e_/.test(d))) throw new Error(diagnostics.join('; '));
  if (tier !== 'fast') commands.push(...supplement(repos, dir, only));
  const unconfigured = analyzed
    .filter(({ name, configured, noAnalyzer }) =>
      noAnalyzer && !configured && !commands.some(c => c.repo === name) && !deferred.some(d => d.repo === name))
    .map(({ name }) => name);
  return { commands, diagnostics, uncovered, deferred, unconfigured };
}

export type PlannedCheck = PlanCommand & { label: string };
export type ChecksResult = Omit<Awaited<ReturnType<typeof plan>>, 'commands'> & {
  label: string;
  commands: PlannedCheck[];
};

export function checksAction(options: ToolOptions): InlineAction<Options | undefined, ChecksResult> {
  return {
    ...TICKET_ACTIONS.checks,
    async run({ run, step, input }) {
      if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) {
        throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'checks 需要对象参数');
      }
      const query = (input ?? {}) as Options;
      const tier = query.tier ?? 'light';
      const label = `plan-${tier}`;
      const planned = await plan(
        frozenLane(run.lane).repos,
        capsuleDir(options.root, run.wi),
        query,
        auditEnabled(run, step),
      );
      return {
        ...planned,
        label,
        commands: planned.commands.map(command => ({ ...command, label })),
      };
    },
  };
}
