import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { healthChecks } from '@polyforge/contract';
import { doctorChecks } from '../src/verbs/doctor/ladder.ts';
import { health } from '../src/health.ts';

const expected = [
  'config', 'workspace mapping', 'workspace dirs', 'workspace layout', 'workspace scratch', 'capsule retention',
  'rebuildable artifacts', 'disk watermark', 'workspace repo clones', 'light verification fallbacks',
  'workspace memory policy', 'pf build', 'python3', 'null device', 'audit tools', 'host prerequisites',
  'environment declarations', 'git identity', 'server reach', 'daemon socket', 'config reload', 'daemon command path',
  'workspace yaml', 'workflow lanes', 'lanes available', 'aihub projects', 'auth',
];

test('doctor binds exactly the ordered report checks; setup and readiness are not regular rungs', () => {
  assert.deepEqual(healthChecks.doctor.map(c => c.name), expected);
  assert.deepEqual(doctorChecks.map(c => c.name), expected.slice(1));
  assert.deepEqual(healthChecks.hostop, ['pageReady', 'authReady', 'socketReady', 'hubReady']);
});

test('the skill enumerates the report once, including warning-only checks', () => {
  const skill = readFileSync(new URL('../../../skills/polyforge/verbs/doctor.md', import.meta.url), 'utf8');
  const tables = skill.slice(skill.indexOf('## The checks'), skill.indexOf('## Workspace repo clones'));
  const names = [...tables.matchAll(/^\| `?([^|`]+)`? \|/gm)].map(match => match[1]!.replaceAll('&nbsp;', ' ')).filter(name => name !== 'Check');
  assert.deepEqual(names.sort(), [...expected].sort());
});

test('registration rejects a missing or extra probe instead of silently changing the report', () => {
  const checks = healthChecks.doctor.slice(1, 2);
  const probe = (): [string, string] => ['pass', 'ok'];
  assert.throws(() => health.register(checks, {}), /workspace mapping/);
  assert.throws(() => health.register(checks, { 'workspace mapping': probe, extra: probe }), /extra/);
  assert.throws(() => health.register([...checks, ...checks], { 'workspace mapping': probe }), /workspace mapping/);
});
