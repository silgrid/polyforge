import { runScenarios } from '../run.mjs';
import { stationRuntime } from './runtime.mjs';
import { startStation } from './station.mjs';

const runtime = stationRuntime(startStation);
try { process.exitCode = await runScenarios(process.argv.slice(2), runtime); }
finally { runtime.close(); }
