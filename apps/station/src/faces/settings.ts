import type { createHarnesses } from '@polyforge/host/host';
import { authorize } from '@polyforge/identity';
import { isHarness, maxAgentRequestBytes, maxInstructionsRequestBytes, type Adapter, type createHarnessInstructions, type createHarnessMcp,
  type createSessionDefaults, type createSubagentSettings, type Harness, type Sessions } from '@polyforge/session/host';
import { maxClientStateRequestBytes, maxHarnessEnvRequestBytes, maxModelConnectionsRequestBytes, maxModelProbeRequestBytes,
  type createClientState, type createHarnessEnv, type createModelConnections } from '@polyforge/settings/host';
import { HttpError, json, readJson, requestAborted } from '../http.ts';
import type { createSettingsService } from '../settings/settings-service.ts';
import { selectPage } from './http.ts';
import type { PageBindings, PageCall } from './page.ts';

export function settingsPages({ harnesses, pi, modelConnections, harnessEnv, harnessMcp, harnessInstructions, subagentSettings, sessionDefaults, agents, skills, settings,
  clientState, native, catalogsChanged }: {
  harnesses: ReturnType<typeof createHarnesses>;
  pi: Adapter;
  modelConnections: ReturnType<typeof createModelConnections>;
  harnessEnv: ReturnType<typeof createHarnessEnv>;
  harnessMcp: ReturnType<typeof createHarnessMcp>;
  harnessInstructions: ReturnType<typeof createHarnessInstructions>;
  subagentSettings: ReturnType<typeof createSubagentSettings>;
  sessionDefaults: Pick<ReturnType<typeof createSessionDefaults>, 'read' | 'write'>;
  agents: Sessions['agents'];
  skills: Sessions['skills'];
  settings: ReturnType<typeof createSettingsService>;
  clientState: ReturnType<typeof createClientState>;
  native: boolean;
  catalogsChanged<T>(result: T): T;
}): PageBindings {
  async function harnessList(call: PageCall) {
    const { req, res, verify } = call;
    const method = call.operation.method;
    let requested: Harness | undefined;
    const input = method === 'POST' ? await readJson(req, 1024) : undefined;
    if (input && Object.hasOwn(input, 'registry')) {
      if (Object.keys(input).length !== 1) throw new HttpError(400, 'Expected only the registry.');
      const refused = await harnesses.setRegistry(input.registry, verify);
      if (refused) throw new HttpError(400, refused);
    } else if (input) {
      const { harness, action } = input;
      const count = Object.keys(input).length;
      const updating = count === 2 && action === 'update';
      if (!isHarness(harness) || (count !== 1 && !updating)) {
        throw new HttpError(400, 'Expected a supported harness and optional update action.');
      }
      requested = harness;
      if (harness === 'antigravity' && call.principal.kind === 'device') {
        throw new HttpError(403, '配对设备不能安装或更新 Antigravity。');
      }
      if (updating) await harnesses.update(harness, verify);
      else await harnesses.initialize(harness, verify);
    }
    const snapshot = await harnesses.snapshot();
    verify();
    const installing = requested && snapshot.harnesses.some(row => row.id === requested && row.state === 'installing');
    const piExtensions = await pi.extensionStatus?.();
    return json(res, installing ? 202 : 200, { ...snapshot, ...(piExtensions && { piExtensions }) });
  }

  async function connections(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method === 'GET') return json(res, 200, modelConnections.read(verify));
    const body = await readJson(req, maxModelConnectionsRequestBytes);
    verify();
    return json(res, 200, catalogsChanged(await modelConnections.write(body, verify)));
  }

  async function models(call: PageCall) {
    const { req, res, url, verify } = call;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const body = await readJson(req, maxModelProbeRequestBytes);
    verify();
    return json(res, 200, await modelConnections.probe(body, verify));
  }

  async function environment(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method === 'GET') return json(res, 200, harnessEnv.read(verify));
    const body = await readJson(req, maxHarnessEnvRequestBytes);
    verify();
    if (body.action === 'reveal' && !authorize(call.principal, selectPage('http', 'POST', url.pathname, native, true)!.operation)) throw new HttpError(403, '环境变量的值请在电脑上查看。');
    return json(res, 200, harnessEnv.write(body, verify));
  }

  async function mcpServers(call: PageCall) {
    const { req, res, verify, params: { harness } } = call;
    if (harness !== 'pi' && harness !== 'claude') throw new HttpError(404, '此 Harness 的 MCP 不在这里管理。');
    if (call.operation.method === 'GET') return json(res, 200, harnessMcp.read(harness));
    const body = await readJson(req, 64 * 1024);
    verify();
    switch (body.action) {
      case 'check': return json(res, 200, await harnessMcp.check(harness));
      case 'add': return json(res, 200, await harnessMcp.add(harness, body as Parameters<typeof harnessMcp.add>[1]));
      case 'remove': return json(res, 200, await harnessMcp.remove(harness, body.name as string));
      default: throw new HttpError(400, 'Expected check, add or remove.');
    }
  }

  async function instructions(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const body = method === 'POST' ? await readJson(req, maxInstructionsRequestBytes) : undefined;
    verify();
    return json(res, 200, body ? harnessInstructions.write(body, verify) : harnessInstructions.read(verify));
  }

  async function subagents(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method === 'GET') return json(res, 200, await subagentSettings.read(verify));
    const body = await readJson(req, 4096);
    verify();
    return json(res, 200, await subagentSettings.write(body, verify));
  }

  async function types(call: PageCall) {
    const { req, res, url, verify } = call;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    const body = await readJson(req, 64 * 1024);
    verify();
    return json(res, 200, await subagentSettings.writeType(body, verify));
  }

  async function defaults(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method === 'GET') return json(res, 200, await sessionDefaults.read(verify));
    const body = await readJson(req, 4096);
    verify();
    return json(res, 200, catalogsChanged(await sessionDefaults.write(body, verify)));
  }

  async function agentsPage(call: PageCall) {
    const { req, res, url, verify } = call;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (call.operation.method === 'GET') return json(res, 200, agents.read());
    const body = await readJson(req, maxAgentRequestBytes);
    verify();
    return json(res, 200, await agents.change(call.principal, body));
  }

  async function agentVersions({ res, params: { id } }: PageCall) {
    return json(res, 200, agents.versions(id));
  }

  async function skillsPage(call: PageCall) {
    const { req, res, url, verify } = call;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (call.operation.method === 'GET') return json(res, 200, skills.read());
    const body = await readJson(req, maxAgentRequestBytes);
    verify();
    return json(res, 200, await skills.change(call.principal, body));
  }

  async function skillVersions({ res, params: { id } }: PageCall) {
    return json(res, 200, skills.versions(id));
  }

  async function settingsPage(call: PageCall) {
    const { req, res, url, origin, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Settings routes do not accept query parameters.');
    if (method === 'GET') return json(res, 200, await settings.read(verify));
    const input = await readJson(req, 24 * 1024);
    if ((input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-server' || input.kind === 'cell-remove') && req.headers.origin !== origin.origin) {
      throw new HttpError(403, 'Workstation Origin required.');
    }
    verify();
    const written = await settings.write(input, verify, requestAborted(res));
    if (input.kind === 'tier') void subagentSettings.refresh();
    return json(res, 200, written);
  }

  async function statePage(call: PageCall) {
    const { req, res, url, verify } = call;
    const method = call.operation.method;
    if (url.search) throw new HttpError(400, 'Client state does not accept query parameters.');
    if (method === 'GET') return json(res, 200, clientState.read());
    const patch = await readJson(req, maxClientStateRequestBytes);
    verify();
    return json(res, 200, clientState.write(patch));
  }

  return {
    'GET /api/harnesses': harnessList,
    'POST /api/harnesses': harnessList,
    'GET /api/settings/connections': connections,
    'POST /api/settings/connections': connections,
    'POST /api/settings/connections/models': models,
    'POST /api/settings/harness-env': environment,
    'GET /api/settings/harness-env': environment,
    'GET /api/settings/harness-mcp/{harness}': mcpServers,
    'POST /api/settings/harness-mcp/{harness}': mcpServers,
    'GET /api/settings/harness-instructions': instructions,
    'POST /api/settings/harness-instructions': instructions,
    'GET /api/settings/subagents': subagents,
    'POST /api/settings/subagents': subagents,
    'POST /api/settings/subagents/types': types,
    'GET /api/settings/session-defaults': defaults,
    'POST /api/settings/session-defaults': defaults,
    'GET /api/settings/agents': agentsPage,
    'POST /api/settings/agents': agentsPage,
    'GET /api/settings/agents/{id}/versions': agentVersions,
    'GET /api/settings/skills': skillsPage,
    'POST /api/settings/skills': skillsPage,
    'GET /api/settings/skills/{id}/versions': skillVersions,
    'GET /api/settings': settingsPage,
    'POST /api/settings/config': settingsPage,
    'GET /api/client-state': statePage,
    'PATCH /api/client-state': statePage,
  };
}
