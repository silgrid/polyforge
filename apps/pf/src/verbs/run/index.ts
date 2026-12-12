import { readFileSync, openSync, closeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import type { ToolInputs } from '@polyforge/execution';

type Call = (path: keyof ToolInputs, input: ToolInputs[keyof ToolInputs], signal?: AbortSignal) => Promise<unknown>;
function body(value: string) { return value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value; }
function parse(args: string[], strings = '', flags = '') {
  const options: Record<string, { type: 'string' | 'boolean'; multiple?: boolean }> = {};
  for (const key of strings.split(' ').filter(Boolean)) options[key] = { type: 'string', multiple: key === 'evidence' };
  for (const key of flags.split(' ').filter(Boolean)) options[key] = { type: 'boolean' };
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
  const { values, positionals } = parse(args.slice(0, sep), 'label unit expect repo', 'heavy');
  if (positionals.length) throw new Error('Unexpected step run argument');
  const lease = await call('/step/run', { ...values, phase: 'begin', argv, cwd: process.cwd() }, signal) as { id: string; path: string; cwd: string };
  let exit = 127;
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
    if (fd === undefined) await call('/step/run', { phase: 'end', id: lease.id, exit });
  }
  return { exit, value: await call('/step/run', { phase: 'end', id: lease.id, exit }) };
}

export async function toolCommand(argv: string[], call: Call, signal?: AbortSignal, project?: string) {
  const [verb, sub, ...args] = argv;
  const path = `/${verb}/${sub}` as keyof ToolInputs;
  const send = async (input: ToolInputs[keyof ToolInputs]) => ({ exit: 0, value: await call(path, input, signal) });
  if (path === '/step/run') return execute(args, call, signal);
  if (path === '/step/plan') {
    const { values, positionals } = parse(args, 'tier repo', 'check-carries');
    if (positionals.length) throw new Error('Unexpected plan argument');
    return send({ tier: values.tier as 'fast' | 'light' | 'full', repo: values.repo as string, checkCarries: !!values['check-carries'] });
  }
  if (path === '/step/handoff') {
    const { required, positionals } = parse(args, 'status body');
    if (positionals.length) throw new Error('Unexpected handoff argument');
    return send({ status: required('status') as 'done' | 'fail' | 'ask', body: body(required('body')) });
  }
  if (path === '/run/landings' || path === '/run/known-red' || path === '/run/release-object') {
    const { values, positionals } = parse(args, 'project from to data');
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
  const [wi, ...tail] = args;
  if (!wi || wi.startsWith('--')) throw new Error('Expected work item');
  if (path === '/run/decide') {
    const { values, positionals, required } = parse(tail, 'next rework why expect evidence per-owner', 'done park fail');
    const expect = /^(.*)@(\d+)$/.exec(required('expect'));
    if (!expect) throw new Error('Expected step@round');
    const actions = (['next', 'rework', 'done', 'park', 'fail'] as const).filter(a => values[a]);
    if (actions.length !== 1 || (positionals.length && !values.evidence)) throw new Error('Expected one decision');
    const [action] = actions;
    return send({ wi, action, why: required('why'), expect: { step: expect[1], round: Number(expect[2]) },
      ...(['next', 'rework'].includes(action) && { target: required(action) }),
      ...(values.evidence && { evidence: [...values.evidence as string[], ...positionals] }),
      ...(values['per-owner'] && { perOwner: required('per-owner') }) });
  }
  if (path === '/run/step' || path === '/run/check') {
    const { values, positionals } = parse(tail, path === '/run/step' ? 'model note' : '', path === '/run/step' ? 'resume' : '');
    if (positionals.length !== 1) throw new Error('Expected step name');
    return send({ wi, step: positionals[0], ...values });
  }
  if (path === '/run/evidence' || path === '/run/sync' || path === '/run/merge') {
    const { values, positionals } = parse(tail, path === '/run/evidence' ? 'step label head' : path === '/run/merge' ? 'heads' : '', path === '/run/sync' ? 'continue' : '');
    if (positionals.length) throw new Error('Unexpected argument');
    if (values.heads) return send({ wi, heads: JSON.parse(body(values.heads as string)) });
    return send({ wi, ...values });
  }
  if (tail.length || !['/run/start', '/run/stop', '/run/show', '/run/wrap'].includes(path)) throw new Error('Unknown tool or argument');
  return send({ wi });
}
