import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dispatcher } from './replay.mjs';

const [, , binary, home, ...args] = process.argv;
const arg = key => args[args.indexOf(key) + 1];
const { PF_WI_ID: wi, PF_STEP: step, PF_CAPSULE: dir } = process.env;
if (!wi || !step || !dir || process.cwd() !== dir || !args.includes('--session-id')) throw Error('Missing step dispatch');
const plans = join(home, 'plans');
const { root, redOn } = JSON.parse(readFileSync(join(plans, 'dispatch.json'), 'utf8'));
const red = join(home, 'red');
const dispatch = dispatcher(root, plans, on => on ? writeFileSync(red, '') : rmSync(red, { force: true }), redOn)(wi, step);
const file = join(arg('--session-dir'), `${arg('--session-id')}.jsonl`);
if (existsSync(file)) args.push('--session', file);
process.execve(binary, [binary, ...args], { ...process.env, ...dispatch });
