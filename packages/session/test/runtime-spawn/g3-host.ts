import { launchStep } from './gates.ts';
const [dir, wi, state] = process.argv.slice(2) as [string, string, string];
const harness = process.argv[5] === 'claude' ? 'claude' : 'pi';
const step = await launchStep(dir, wi, state, 'm-g3', harness, [], undefined, undefined, process.argv[6]);
process.stdout.write(`ready ${step.pid}\n`);
setInterval(() => {}, 60_000);
