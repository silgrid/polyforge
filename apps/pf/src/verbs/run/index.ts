import { readFileSync, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { toolOps } from '@polyforge/contract';
import { stationClient } from '@polyforge/execution';
import { ExitStatus, parseCommandArgs, subFlags, type Writer, type Verb, type CliContext } from '../../kernel/index.ts';
import type { ToolInputs } from '@polyforge/execution';

type Call = (path: keyof ToolInputs, input: ToolInputs[keyof ToolInputs], signal?: AbortSignal) => Promise<unknown>;
function body(value: string) { return value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value; }
function parse(args: string[], strings: string[] = [], flags: string[] = []) {
  const options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }> = {};
  for (const key of strings) options[key.slice(2)] = { type: 'string', multiple: key === '--evidence' };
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
  const { values, positionals } = parse(args.slice(0, sep), ['--label', '--unit', '--expect', '--repo'], ['--heavy']);
  if (positionals.length) throw new Error('Unexpected step run argument');
  const lease = await call('/step/run', { ...values, phase: 'begin', argv, cwd: process.cwd() }, signal) as { id: string; path: string; cwd: string };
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

export async function toolCommand(argv: string[], call: Call, signal?: AbortSignal, project?: string, handoff?: { stderr: Writer; read: typeof body }) {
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
    return send({ status: status.value as 'done' | 'fail' | 'ask', body: (handoff?.read ?? body)(report.value) });
  }
  if (path === '/run/landings' || path === '/run/known-red' || path === '/run/release-object') {
    const { values, positionals } = parse(args, ['--project', '--from', '--to', '--data']);
    const name = values.project as string || project;
    if (!name) throw new Error('Expected project');
    if (path === '/run/known-red') {
      const [action = 'list'] = positionals;
      if (!['list', 'open', 'close'].includes(action) || positionals.length > 1) throw new Error('Expected list, open or close');
      return send({ project: name, action: action as 'list' | 'open' | 'close', data: values.data && JSON.parse(body(values.data as string)) });
    }
    if (positionals.length) throw new Error('Unexpected project argument');
    return send({ project: name, from: values.from as string, to: values.to as string });
  }
  if (path === '/agent/start') {
    const { values, positionals } = parse(args, ['--role', '--harness', '--model', '--effort', '--cwd', '--context'], ['--resume']);
    const role = values.role;
    if (role !== 'step' && role !== 'ticket-butler') throw new Error('Expected --role ticket-butler|step');
    const [wi, step] = positionals;
    if (!wi || wi.startsWith('--')) throw new Error('Expected work item');
    const common = {
      ...(values.harness !== undefined && { harness: values.harness }),
      ...(values.model !== undefined && { model: values.model }),
      ...(values.effort !== undefined && { effort: values.effort }),
      ...(values.context !== undefined && { context: body(values.context as string) }),
    };
    if (role === 'step') {
      if (!step || positionals.length !== 2) throw new Error('Expected step name');
      if (values.cwd !== undefined) throw new Error('Unexpected --cwd');
      return send({ role, wi, step, ...common, ...(values.resume && { resume: true }) });
    }
    if (positionals.length !== 1) throw new Error('Unexpected ticket-butler argument');
    if (values.resume) throw new Error('Unexpected --resume');
    return send({ role, wi, ...common, ...(values.cwd !== undefined && { cwd: values.cwd }) });
  }
  const [wi, ...tail] = args;
  if (!wi || wi.startsWith('--')) throw new Error('Expected work item');
  if (path === '/run/decide') {
    const { values, positionals, required } = parse(tail, ['--next', '--rework', '--why', '--expect', '--evidence', '--per-owner', '--question', '--note'], ['--done', '--park', '--fail', '--accept']);
    const expect = /^(.*)@(\d+)$/.exec(required('expect'));
    if (!expect) throw new Error('Expected step@round');
    const actions = (['next', 'rework', 'accept', 'done', 'park', 'fail'] as const).filter(a => values[a]);
    if (actions.length !== 1 || (positionals.length && !values.evidence)) throw new Error('Expected one decision');
    const [action] = actions;
    if (action === 'park' ? values.question === undefined : values.question !== undefined) {
      throw new Error(action === 'park' ? 'Expected --question' : 'Unexpected --question');
    }
    if (action === 'rework' ? values.note !== undefined && !String(values.note).trim() : values.note !== undefined) {
      throw new Error(action === 'rework' ? 'Expected --note text' : 'Unexpected --note');
    }
    return send({ wi, action, why: required('why'), expect: { step: expect[1], round: Number(expect[2]) },
      ...(action === 'park' && { question: required('question') }),
      ...(action === 'rework' && values.note !== undefined && { note: values.note }),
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
    const { values, positionals } = parse(tail, path === '/run/evidence' ? ['--step', '--label', '--head'] : path === '/run/merge' ? ['--heads'] : [], path === '/run/sync' ? ['--continue'] : []);
    if (positionals.length) throw new Error('Unexpected argument');
    if (values.heads) return send({ wi, heads: JSON.parse(body(values.heads as string)) });
    return send({ wi, ...values });
  }
  if (tail.length || !['/run/start', '/run/stop', '/run/show', '/run/publish', '/run/wrap'].includes(path)) throw new Error('Unknown tool or argument');
  return send({ wi });
}

export async function dispatchTool(cli: CliContext, argv: string[], handoffBody?: typeof body) {
  const { exit, value } = await toolCommand(argv, async (path, input, signal) => {
    const op = toolOps.find(row => row.path === path);
    if (!op) throw new Error(`Unknown tool: ${path}`);
    if ('wi' in input) cli.bindRef(input.wi);
    const raw = await stationClient(await cli.engine())(op, { body: input, signal });
    return raw.length ? JSON.parse(raw.toString()) : null;
  }, undefined, cli.env.PF_BUTLER_PROJECT, handoffBody && { stderr: cli.stderr, read: handoffBody });
  cli.stdout.write(JSON.stringify(value) + '\n');
  if (exit) throw new ExitStatus(exit);
}

export const verbs: Record<string, Verb> = {
  run: {
    usage: `pf run <${toolOps.filter(r => r.path.startsWith('/run/')).map(r => r.path.slice(5)).join('|')}> [wi] [options]\n` +
      '       pf run evidence <wi> [--step ID] [--label LABEL] [--head HEAD]\n' +
      '       pf run check <wi> <step>\n' +
      '       pf run decide <wi> (--next STEP|--rework STEP [--note TEXT]|--accept|--park --question TEXT|--done|--fail) --why TEXT --expect STEP@ROUND [--evidence ID]... [--per-owner ID]\n' +
      '       pf run sync <wi> [--continue] | pf run merge <wi> [--heads JSON]\n' +
      '       pf run landings | release-object [--project NAME] [--from REF] [--to REF]\n' +
      '       pf run known-red [list|open|close] [--project NAME] [--data JSON]',
    setup() {},
    run: (cli, _fs, args) => dispatchTool(cli, ['run', ...args]),
  },
};
