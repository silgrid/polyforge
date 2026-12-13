#!/usr/bin/env node
// A fake Pi for the settings tests: `--mode rpc --no-session --no-extensions --offline` answers get_state and
// get_available_models (a file `managed-model` beside the working directory adds a managed connection's model;
// `no-models` lists none). The station's pf is no program any more: the settings tests run it in process against
// test/settings/settings-station.ts.
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const emit = value => console.log(JSON.stringify(value));
if (args[0] === '--mode') {
  if (!args.includes('--no-session') || !args.includes('--no-extensions') || !args.includes('--offline')) process.exit(7);
  const model = { id: 'swift', name: 'Fast Model', provider: 'fixture', contextWindow: 16000, input: ['text', 'image'],
    cost: { input: 2.5, output: 4 }, reasoning: true, thinkingLevelMap: { minimal: null, xhigh: 'extra', max: null },
    apiKey: 'fixture-secret', headers: { Authorization: 'fixture-secret' }, baseUrl: 'https://fixture-secret.test' };
  const models = [model, { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', reasoning: false, input: ['text'] },
    { id: 'looks-like-reasoning', name: 'Unreported Model', provider: 'gateway-fixture', reasoning: 'true', cost: { input: 'unknown', output: -1 } }];
  // A connection added in 设置 → Harness: Pi lists it under its internal provider key.
  if (existsSync('managed-model')) models.push({ id: 'team-chat', name: 'Team Chat', provider: readFileSync('managed-model', 'utf8').trim() });
  // No model connection yet: Pi lists no model.
  if (existsSync('no-models')) models.length = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, type } = JSON.parse(line);
    if (!['get_state', 'get_available_models'].includes(type)) process.exit(7);
    emit({ id, type: 'response', command: type, success: true,
      data: type === 'get_state' ? { model, thinkingLevel: 'medium' } : { models } });
  }
} else process.exit(7);
