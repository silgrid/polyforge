import { launchStep } from './gates.ts';
const [dir, wi, state] = process.argv.slice(2) as [string, string, string];
const step = await launchStep(dir, wi, state, 'm-g3', 'pi', [], undefined, undefined, process.argv[5]);
process.stdout.write(`ready ${step.pid}\n`);
setInterval(() => {}, 60_000);
