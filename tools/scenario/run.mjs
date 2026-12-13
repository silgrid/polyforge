import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { replay } from './lib/replay.mjs';
import { stationRuntime } from './lib/runtime.mjs';

const root = join(import.meta.dirname, 'cases');
const strict = new Set(['limit', 'ask', 'line', 'restart']);

export function select(scenario) {
  const names = readdirSync(root).filter(name => scenario === 'all' || name === scenario);
  if (!names.length || (scenario === 'all' && names.length !== 10)) throw Error(`Invalid scenario selection: ${scenario}`);
  return names.map(name => ({
    name, world: JSON.parse(readFileSync(join(root, name, 'world.json'), 'utf8')),
    check: join(root, name, 'check.mjs'),
  }));
}

export async function batch(scenarios, times, dir, execute) {
  let exit = 0;
  for (const scenario of scenarios) {
    const { name } = scenario;
    let passed = 0;
    for (let n = 1; n <= times; n++) {
      const path = join(dir, `${name}-${n}`);
      mkdirSync(path);
      const result = { name, n, exit: 1 };
      try {
        await execute(scenario, n, path);
        result.exit = 0;
        passed++;
      } catch (err) {
        result.error = err.stack ?? String(err);
      }
      writeFileSync(join(path, 'result.json'), JSON.stringify(result, null, 2) + '\n');
      console.log(`${path} exit=${result.exit}`, result.error?.split('\n')[0] ?? '');
    }
    const need = strict.has(name) ? times : Math.ceil(times * 2 / 3);
    if (passed < need) exit = 1;
    console.log(`${name}: ${passed}/${times} (need ${need})`);
  }
  return exit;
}

export async function runScenarios(args, runtime, dir = mkdtempSync(join(tmpdir(), 'scenario-results-'))) {
  const { values } = parseArgs({ args, options: { scenario: { type: 'string' }, times: { type: 'string', default: '1' } } });
  const times = Number(values.times);
  if (!Number.isSafeInteger(times) || times < 1) throw Error('--times requires a positive integer');
  const scenarios = select(values.scenario);
  return batch(scenarios, times, dir, (scenario, n, path) => replay(scenario, n, path, runtime));
}

if (import.meta.main) {
  const runtime = stationRuntime();
  try {
    process.exitCode = await runScenarios(process.argv.slice(2), runtime);
  } finally { runtime.close(); }
}
