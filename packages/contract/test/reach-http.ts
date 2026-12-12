import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { declaration } from './reach-paths.ts';
import type { Principal, Row } from './reach-rows.ts';

// Only the admission functions: constructing a station would start samplers and touch host state.
function compile(file: string, names: string[], result: string) {
  const source = names.map(name => declaration(file, name)).join('\n');
  const { outputText } = ts.transpileModule(`(() => { ${source}\nreturn ${result}; })`, {
    compilerOptions: { target: ts.ScriptTarget.ES2024 },
  });
  return (bindings: Record<string, unknown>) => runInNewContext(outputText, bindings)();
}

const station = compile('station.ts', [
  'handle', 'onUpgrade', 'previewOrigin', 'previewRefusal', 'previewOriginRefusal', 'embedded',
  'agentRoute', 'loginRequired', 'writeRoute', 'authorizeRequest', 'handleApi',
], '({handle, onUpgrade})');
const deviceRoutes = compile('devices.ts', ['handleOpen', 'handle', 'devicePath', 'idPattern', 'refuse'], '({handle, handleOpen})');

class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const accepted = Symbol('reached handler');
const reach = () => { throw accepted; };
const noop = () => {};
const pattern = (file: string, name: string) => compile(file, [name], name)({});
const streamRoute = pattern('event-stream.ts', 'streamRoute');
const debugPath = pattern('debug-snapshot.ts', 'debugPath');
const resourcesPath = pattern('host-resources.ts', 'resourcesPath');

function fixture(row: Row, who: Principal) {
  const token = who === 'host' || who === 'device' ? who : undefined;
  const device = who === 'device' ? 'paired' : undefined;
  const auth = {
    authenticated: () => token, active: (value: string) => !!value && value === token,
    device: () => device, adopt: noop, logout: reach, retryAfter: () => 0, login: reach,
  };
  const devices = {
    ...deviceRoutes({
      auth, HttpError: Refusal, claim: reach, login: reach, body: noop,
      sha256: () => 'sample', sweep: reach, tickets: new Map(), devices: { get: reach, values: reach }, json: reach,
      maxDevices: 1,
    }),
    sessionDevice: () => device, refresh: noop,
  };
  const pathname = row.path.replace('{path...}', '8080/sample').replaceAll('{id}', 'a'.repeat(16));
  const previewOf = row.face === 'preview' ? {} : undefined;
  const url = { pathname, search: '' };
  const origin = {};
  const config = { native: row.variant === 'standard' ? undefined : {} };
  const settings = ['/api/settings/harness-env', '/api/settings/harness-instructions'];
  const routes = [devices.handle, () => settings.includes(pathname) ? false : reach()];
  return station({
    auth, devices, config, routes, web: true, closing: false, HttpError: Refusal, sameOrigin: () => true,
    failure: (error: unknown) => { throw error; },
    admit: () => ({ url, origin, previewOf }), origins: { previewOf: () => origin },
    serveApp: reach, serveFrame: reach, isFilesPath: (p: string) => p === '/files' || p.startsWith('/files/'),
    www: { redirect: reach, serve: reach, refusePage: refuse },
    preview: { serve: reach, upgrade: reach, refusePage: refuse },
    rawReply: refuse, json: reach, streamRoute, debugPath, resourcesPath,
    handleDebug: reach, handleResources: reach, debugSources: {}, resourceSampler: {}, changeMaintenance: reach,
    currentMaintenance: noop, alignButlers: noop, writes: new Set(),
    harnesses: { snapshot: reach, initialize: reach }, isHarness: () => true,
    readJson: () => row.variant === 'reveal' ? { action: 'reveal' } : { harness: 'sample' },
    harnessEnv: { read: reach, write: reach }, harnessInstructions: { read: reach, write: reach },
    maxHarnessEnvRequestBytes: 1, maxInstructionsRequestBytes: 1,
  });
}

function refuse(_: unknown, status: number) {
  throw new Refusal(status, 'preview');
}

export async function httpAllows(row: Row, who: Principal): Promise<boolean> {
  const { handle, onUpgrade } = fixture(row, who);
  const req = { method: ['*', 'UPGRADE'].includes(row.method) ? 'GET' : row.method, headers: {}, headersDistinct: {} };
  const res = { setHeader: noop, writeHead: reach, on: noop, destroy: noop };
  try {
    if (row.method === 'UPGRADE') onUpgrade(req, res, new Uint8Array());
    else await handle(req, res);
  } catch (error) {
    if (error === accepted) return true;
    if (error instanceof Refusal && [401, 403].includes(error.status)) return false;
    throw error;
  }
  assert.fail(`${row.path}: fixture did not reach a decision`);
}
