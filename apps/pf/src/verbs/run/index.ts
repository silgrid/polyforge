import { readFileSync, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { toolOps } from '@polyforge/contract';
import { stationClient } from '@polyforge/execution';
import { ExitStatus, parseCommandArgs, subFlags, type Writer, type Verb, type CliContext } from '../../kernel/index.ts';
import { callBoundMs, maxCallMs } from '../../kernel/stepctx.ts';
import { withStationSession } from '../../transport/index.ts';
import type { CommandInput, ToolInputs } from '@polyforge/execution';

type Call = (path: keyof ToolInputs, input: ToolInputs[keyof ToolInputs], signal?: AbortSignal) => Promise<unknown>;
export const textOf = (value: string) => value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
function parse(args: string[], strings: string[] = [], flags: string[] = []) {
  const options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }> = {};
  for (const key of strings) options[key.slice(2)] = { type: 'string', multiple: ['--evidence', '--option'].includes(key) };
  for (const key of flags) options[key.slice(2)] = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  function required(key: string) {
    const value = values[key];
    if (typeof value !== 'string' || !value) throw new Error(`Expected --${key}`);
    return value;
  }
  return { values, positionals, required };
}
async function execute(args: string[], call: Call, signal?: AbortSignal) {
  const sep = args.indexOf('--');
  if (sep < 0 || !args[sep + 1]) throw new Error('Expected -- <command>');
  const argv = args.slice(sep + 1);
  const { values, positionals } = parse(args.slice(0, sep), ['--label', '--unit', '--expect', '--repo'], ['--heavy', '--exclusive']);
  if (positionals.length) throw new Error('Unexpected step run argument');
  const lease = await call('/step/run', { ...values, phase: 'begin', argv, cwd: process.cwd() }, signal) as { id: string; path: string; cwd: string; waiting?: string };
  if (lease.waiting) return { exit: 75, value: lease };
  let exit = 127;
  let value: unknown;
  let fd: number | undefined;
  try {
    fd = openSync(lease.path, 'w');
    const child = spawn(argv[0], argv.slice(1), { cwd: lease.cwd, stdio: ['ignore', fd, fd], signal });
    exit = await new Promise<number>(resolve => {
      child.once('error', () => resolve(127));
      child.once('close', code => resolve(code ?? 128));
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
    value = await call('/step/run', { phase: 'end', id: lease.id, exit });
  }
  return { exit, value };
}

export async function toolCommand(argv: string[], call: Call, signal?: AbortSignal, project?: string, handoff?: { stderr: Writer; read: typeof textOf }) {
  const [verb, sub, ...args] = argv;
  const path = `/${verb}/${sub}` as keyof ToolInputs;
  const send = async (input: ToolInputs[keyof ToolInputs]) => ({ exit: 0, value: await call(path, input, signal) });
  if (path === '/step/run') return execute(args, call, signal);
  if (path === '/step/plan') {
    const { values, positionals } = parse(args, ['--tier', '--repo'], ['--check-carries']);
    if (positionals.length) throw new Error('Unexpected plan argument');
    return send({ tier: values.tier as 'fast' | 'light' | 'full', repo: values.repo as string, checkCarries: !!values['check-carries'] });
  }
  if (path === '/step/handoff') {
    const flags = subFlags(handoff ?? process, 'step handoff');
    const status = flags.string('status', '', 'done | fail | ask');
    const report = flags.string('body', '', 'the handoff body: @file (or - for stdin)');
    if (parseCommandArgs(flags, args).length) throw new Error('Unexpected handoff argument');
    if (!status.value) throw new Error('Expected --status');
    if (!report.value) throw new Error('Expected --body');
    return send({ status: status.value as 'done' | 'fail' | 'ask', body: (handoff?.read ?? textOf)(report.value) });
  }
  if (path === '/run/landings' || path === '/run/known-red' || path === '/run/release-object') {
    const { values, positionals } = parse(args, ['--project', '--from', '--to', '--data']);
    const name = values.project as string || project;
    if (!name) throw new Error('Expected project');
    if (path === '/run/known-red') {
      const [action = 'list'] = positionals;
      if (!['list', 'open', 'close'].includes(action) || positionals.length > 1) throw new Error('Expected list, open or close');
      return send({ project: name, action: action as 'list' | 'open' | 'close', data: values.data && JSON.parse(textOf(values.data as string)) });
    }
    if (positionals.length) throw new Error('Unexpected project argument');
    return send({ project: name, from: values.from as string, to: values.to as string });
  }
  if (path === '/agent/start') {
    const { values, positionals } = parse(args, ['--role', '--harness', '--model', '--effort', '--context'], ['--resume']);
    const role = values.role;
    if (role !== 'step') throw new Error('Expected --role step');
    const [wi, step] = positionals;
    if (!wi || wi.startsWith('--')) throw new Error('Expected work item');
    if (!step || positionals.length !== 2) throw new Error('Expected step name');
    return send({ role, wi, step,
      ...(values.harness !== undefined && { harness: values.harness }),
      ...(values.model !== undefined && { model: values.model }),
      ...(values.effort !== undefined && { effort: values.effort }),
      ...(values.context !== undefined && { context: textOf(values.context as string) }),
      ...(values.resume && { resume: true }) });
  }
  const [wi, ...tail] = args;
  if (!wi || wi.startsWith('--')) throw new Error('Expected work item');
  if (path === '/run/decide') {
    const { values, positionals, required } = parse(tail, ['--next', '--rework', '--why', '--expect', '--evidence', '--per-owner', '--question', '--option'], ['--done', '--park', '--fail']);
    const expect = /^(.*)@(\d+)$/.exec(required('expect'));
    if (!expect) throw new Error('Expected step@round');
    const actions = (['next', 'rework', 'done', 'park', 'fail'] as const).filter(a => values[a]);
    if (actions.length !== 1 || (positionals.length && !values.evidence)) throw new Error('Expected one decision');
    const [action] = actions;
    if (action === 'park' ? values.question === undefined : values.question !== undefined) {
      throw new Error(action === 'park' ? 'Expected --question' : 'Unexpected --question');
    }
    const labels = (values.option ?? []) as string[];
    if (action !== 'park' && labels.length) throw new Error('Unexpected --option');
    if (labels.includes('')) throw new Error('Expected --option');
    return send({ wi, action, why: required('why'), expect: { step: expect[1], round: Number(expect[2]) },
      ...(action === 'park' && { question: required('question') }),
      ...(labels.length && { options: labels.map((label, i) => ({ id: String(i + 1), label })) }),
      ...(['next', 'rework'].includes(action) && { target: required(action) }),
      ...(values.evidence && { evidence: [...values.evidence as string[], ...positionals] }),
      ...(values['per-owner'] && { perOwner: required('per-owner') }) });
  }
  if (path === '/run/check') {
    const { positionals } = parse(tail);
    if (positionals.length !== 1) throw new Error('Expected step name');
    return send({ wi, step: positionals[0] });
  }
  if (path === '/run/evidence' || path === '/run/sync' || path === '/run/merge') {
    const { values, positionals } = parse(tail, path === '/run/evidence' ? ['--step', '--label', '--head'] : path === '/run/merge' ? ['--heads', '--per-owner'] : [], path === '/run/sync' ? ['--continue'] : []);
    if (positionals.length) throw new Error('Unexpected argument');
    if (path === '/run/merge') return send({ wi, ...(values.heads && { heads: JSON.parse(textOf(values.heads as string)) }),
      ...(values['per-owner'] && { perOwner: values['per-owner'] }) });
    return send({ wi, ...values });
  }
  if (tail.length || !['/run/start', '/run/stop', '/run/show', '/run/publish', '/run/wrap'].includes(path)) throw new Error('Unknown tool or argument');
  return send({ wi });
}

export async function dispatchTool(cli: CliContext, argv: string[], handoffBody?: typeof textOf) {
  const { exit, value } = await toolCommand(argv, async (path, input, signal) => {
    const op = toolOps.find(row => row.path === path);
    if (!op) throw new Error(`Unknown tool: ${path}`);
    if ('wi' in input) cli.bindRef(input.wi);
    if ('project' in input) cli.bindProject(input.project);
    const begin = path === '/step/run' && (input as CommandInput).phase === 'begin';
    const bound = begin ? callBoundMs(cli.env) || maxCallMs : undefined;
    const raw = await stationClient(withStationSession(await cli.engine(bound), cli.env))(op, { body: bound ? { ...input, wait: Math.floor(bound / 2) } : input, signal });
    return raw.length ? JSON.parse(raw.toString()) : null;
  }, undefined, cli.env.PF_BUTLER_PROJECT, handoffBody && { stderr: cli.stderr, read: handoffBody });
  cli.stdout.write(JSON.stringify(value) + '\n');
  const { waiting } = (value ?? {}) as { waiting?: string };
  if (exit && waiting) cli.stderr.write(`pf step run: ${waiting}，原样再跑一次这条命令\n`);
  if (exit) throw new ExitStatus(exit);
}

const runActions = toolOps.filter(row => row.path.startsWith('/run/')).map(row => row.path.slice('/run/'.length));

export const verbs: Record<string, Verb> = {
  run: {
    usage: `pf run <${runActions.join('|')}> [wi] [options]\n` +
      '       pf run evidence <wi> [--step ID] [--label LABEL] [--head HEAD]\n' +
      '       pf run check <wi> <step>\n' +
      '       pf run decide <wi> (--next STEP|--rework STEP|--park --question TEXT [--option LABEL]...|--done|--fail) --why TEXT --expect STEP@ROUND [--evidence ID]... [--per-owner ID]\n' +
      '       pf run sync <wi> [--continue] | pf run merge <wi> [--heads JSON] [--per-owner ID]\n' +
      '       pf run landings | release-object [--project NAME] [--from REF] [--to REF]\n' +
      '       pf run known-red [list|open|close] [--project NAME] [--data JSON]',
    setup() {},
    async run(cli, _fs, args) {
      if (!runActions.includes(args[0]!)) throw new Error(`run: expected ${runActions.join('|')} (see \`pf help run\`)`);
      return dispatchTool(cli, ['run', ...args]);
    },
  },
};
