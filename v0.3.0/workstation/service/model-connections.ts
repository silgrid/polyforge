import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync, constants } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { piEfforts } from './harness-options.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { savedDefaultModel } from './session-defaults.ts';

import type { HarnessExecutable } from './harnesses.ts';

export const maxModelConnectionsRequestBytes = 8 * 1024;
export type ModelConnectionProtocol = 'openai-completions' | 'anthropic-messages';
export type ModelConnectionDraft = { name: string; protocol: ModelConnectionProtocol; address: string; apiKey?: string; modelId?: string };
export type ModelConnectionRef = { id: string; version: string };
/** Values configured in Pi's models.json entry (absent = Pi's default). */
export type ConnectionModel = {
  id: string; name: string; enabled: boolean; reasoning?: boolean; efforts?: string[];
  contextTokens?: number; imageInput?: boolean; inputPrice?: number; outputPrice?: number;
};
export type ModelConnection = ModelConnectionRef & {
  name: string;
  protocol: ModelConnectionProtocol;
  harness: 'pi' | 'claude';
  authentication: 'third-party';
  address: string;
  hasApiKey: boolean;
  status: { label: string; tone: 'green' | 'amber' };
  lastCheck?: string;
  models: ConnectionModel[];
};

type Marker = { name: string; address: string; modelId?: string };
type NativeFile = { path: string; target: string; version: string; value: Data };
type SavedConnection = { protocol: ModelConnectionProtocol; id: string; marker: Marker; ready: boolean; hasApiKey: boolean;
  models: ModelConnection['models']; disabled: Data[]; file: NativeFile };
type Config = {
  state: string; cwd: string; localFixtureOrigin?: string; executable?: HarnessExecutable;
  /** Capability tiers and lane steps naming a Pi model (settings-service modelReferences); undefined when unreadable. */
  modelReferences: (provider: string, modelId: string) => Promise<readonly string[] | undefined>;
};

const openai = 'openai-completions';
const anthropic = 'anthropic-messages';
const claudeId = 'claude-gateway';
const markerKey = 'polyforgeConnection';
const providerId = /^polyforge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tokenName = 'ANTHROPIC_AUTH_TOKEN';
const baseUrlName = 'ANTHROPIC_BASE_URL';
const claudeAuthKeys = [tokenName, baseUrlName, 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/;
// Pi's auth.json key for a built-in provider. The managed namespace stays in models.json.
const authProviderPattern = /^(?!polyforge-)[a-z][a-z0-9-]{0,63}$/;
const metadataFields = ['contextTokens', 'imageInput', 'efforts', 'inputPrice', 'outputPrice'] as const;
// Pi maps unmapped levels through high to the provider default; xhigh and max need an explicit value.
const mappedByDefault = new Set(['off', 'minimal', 'low', 'medium', 'high']);
const maxNativeBytes = 4 * 1024 * 1024;
const maxContextTokens = 100_000_000;
const maxPrice = 1_000_000;
// Reject non-public IP literals without resolving hostnames during Settings operations.
const reservedGatewayIPs = new BlockList();
for (const [host, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reservedGatewayIPs.addSubnet(host, prefix);
for (const [host, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reservedGatewayIPs.addSubnet(host, prefix, 'ipv6');
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const conflict = (message = '连接配置已变更，请刷新后重试。') => new HttpError(409, message);
const invalid = (message: string) => new HttpError(400, message);

function isProtocol(value: unknown): value is ModelConnectionProtocol {
  return value === openai || value === anthropic;
}

// Pi and Claude keep their configuration in their default directories under HOME.
const piFile = (file: string) => join(homedir(), '.pi', 'agent', file);
const claudeFile = (file: string) => join(homedir(), '.claude', file);

function parseNative(text: string, jsonc: boolean): Data {
  if (jsonc) {
    // Pi's models.json loader supports a BOM, line comments and trailing commas.
    text = text.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => match[0] === '"' ? match : '')
      .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) => tail ?? match);
    if (!text.trim()) return {};
  }
  const value = record(JSON.parse(text));
  if (!value) throw conflict('原生配置必须是 JSON 对象。');
  return value;
}

function readNative(path: string, jsonc = false): NativeFile {
  let target = path;
  let fd: number | undefined;
  try {
    try { lstatSync(path); }
    catch (error) {
      if (missing(error)) return { path, target, version: 'missing', value: {} };
      throw error;
    }
    // Match pi-web's write-through behavior for operator-managed dotfile symlinks.
    target = realpathSync(path);
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size > maxNativeBytes) throw conflict('原生配置文件类型或大小不受支持。');
    const value = parseNative(readFileSync(fd, 'utf8'), jsonc);
    const after = fstatSync(fd, { bigint: true });
    if (after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs || after.size !== info.size) throw conflict();
    // An opaque file revision contains no digest of credential material.
    const version = createHash('sha256').update(`${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`).digest('hex');
    return { path, target, version, value };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw conflict('无法读取原生配置，请检查文件格式和权限。');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writePrivate(path: string, value: Data, verify: () => void): void {
  const tmp = join(dirname(path), `.polyforge-${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    verify();
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function configObject(value: Data, key: string): Data {
  if (!Object.hasOwn(value, key)) return {};
  const result = record(value[key]);
  if (!result) throw conflict('原生配置结构不受支持。');
  return result;
}

function text(value: unknown, length: number): string | undefined {
  return typeof value === 'string' && value === value.trim() && value.length > 0 && value.length <= length &&
    !/[\p{Cc}\p{Cf}]/u.test(value) ? value : undefined;
}

function literalKey(value: unknown): string | undefined {
  // pi-web's model-discovery guard rejects !commands and $ENV expressions.
  // Reject Pi's escape syntax too, so the native resolver sends the literal entered by the user.
  return typeof value === 'string' && /^[!-~]{1,4096}$/.test(value) && !value.startsWith('!') &&
    !/\$[A-Za-z_{!$]/.test(value) ? value : undefined;
}

function exposesKey(fields: readonly (string | undefined)[], key: unknown): boolean {
  return typeof key === 'string' && !!key && fields.some(value => value?.includes(key));
}

function normalizeAddress(raw: unknown, fixtureOrigin?: string): string {
  const input = text(raw, 1024);
  const error = () => invalid('请输入 HTTP 或 HTTPS 公网接口地址，可指定端口，且不能包含凭据、查询参数或片段。');
  const authority = input && /^https?:\/\/(\[[\da-f:.]+\]|[^/:]+)(?::\d+)?(?:\/|$)/i.exec(input);
  if (!input || !authority || /[\s\\?#@%]/u.test(input)) throw error();
  let url: URL;
  try { url = new URL(input); } catch { throw error(); }
  if (url.username || url.password || url.search || url.hash || url.port === '0' || url.href.includes('%')) throw error();
  const address = url.href.replace(/\/+$/, '');
  if (address.length > 1024) throw error();
  if (fixtureOrigin && url.origin === fixtureOrigin && authority[1] === '127.0.0.1') return address;
  const host = url.hostname;
  if (isIP(host) === 4) {
    if (host !== authority[1] || reservedGatewayIPs.check(host)) throw error();
  } else if (host.startsWith('[')) {
    const ip = host.slice(1, -1);
    if (!/^[23][\da-f]{3}:/i.test(ip) || reservedGatewayIPs.check(ip, 'ipv6')) throw error();
  } else if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(host) ||
      /\.(?:localhost|local|internal|lan|home|arpa)$/i.test(host)) throw error();
  return address;
}

function marker(value: unknown): Marker | undefined {
  const data = record(value);
  const name = text(data?.name, 60);
  const address = text(data?.address, 1024);
  const model = text(data?.modelId, 160);
  if (!name || !address) return;
  return { name, address, ...(model ? { modelId: model } : {}) };
}

function validModelId(value: unknown): value is string {
  return typeof value === 'string' && modelIdPattern.test(value);
}

function piModelIds(value: unknown): string[] | undefined {
  const data = record(value);
  // Read the former single-model marker so existing connections can be edited in place.
  const ids = data && Object.hasOwn(data, 'modelIds') ? data.modelIds : [data?.modelId];
  if (Array.isArray(ids) && ids.every(validModelId) && new Set(ids).size === ids.length) return ids;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxContextTokens ? value : undefined;
}

function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maxPrice ? value : undefined;
}

function plainModel(value: unknown): Data | undefined {
  // Managed models inherit the provider transport. A per-model transport means the native file changed.
  const model = record(value);
  return model && validModelId(model.id) && model.baseUrl === undefined && model.api === undefined && model.headers === undefined
    ? model : undefined;
}

function disabledModels(value: unknown): Data[] | undefined {
  // Pi has no per-model switch. A disabled model leaves Pi's models list and waits in the marker with its metadata.
  const data = record(value);
  if (!data || !Object.hasOwn(data, 'disabledModels')) return [];
  if (!Array.isArray(data.disabledModels)) return;
  const models = data.disabledModels.map(plainModel);
  if (models.every(model => model !== undefined) && new Set(models.map(model => model.id)).size === models.length) return models;
}

// The configured levels, with the same rules as Pi's getSupportedThinkingLevels. An empty list means no reasoning.
function modelEfforts(row: Data): string[] | undefined {
  if (row.reasoning === false) return [];
  if (row.reasoning !== true) return;
  const map = record(row.thinkingLevelMap);
  return piEfforts.filter(level => map?.[level] !== null && (mappedByDefault.has(level) || typeof map?.[level] === 'string'));
}

function modelRow(row: Data, enabled: boolean, ready: boolean): ConnectionModel {
  const id = row.id as string;
  if (!ready) return { id, name: id, enabled };
  const efforts = modelEfforts(row);
  const contextTokens = positive(row.contextWindow);
  const input = Array.isArray(row.input) && row.input.every(item => typeof item === 'string') ? row.input : undefined;
  const cost = record(row.cost);
  const inputPrice = price(cost?.input);
  const outputPrice = price(cost?.output);
  return {
    id, name: id, enabled,
    ...(typeof row.reasoning === 'boolean' ? { reasoning: row.reasoning } : {}),
    ...(efforts ? { efforts } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    ...(input ? { imageInput: input.includes('image') } : {}),
    ...(inputPrice === undefined ? {} : { inputPrice }),
    ...(outputPrice === undefined ? {} : { outputPrice }),
  };
}

function checkMetadata(input: Data): void {
  if (!metadataFields.some(field => Object.hasOwn(input, field))) throw invalid('请至少修改一项模型参数。');
  const { contextTokens, imageInput, efforts, inputPrice, outputPrice } = input;
  const set = (value: unknown) => value !== undefined && value !== null;
  if (set(contextTokens) && !positive(contextTokens)) throw invalid('上下文长度须为正整数，或留空。');
  if (set(imageInput) && typeof imageInput !== 'boolean') throw invalid('图片输入须为支持、不支持或未知。');
  if (set(efforts) && (!Array.isArray(efforts) || !efforts.every(level => typeof level === 'string' && piEfforts.includes(level)) ||
      new Set(efforts).size !== efforts.length)) throw invalid('思考档位无效。');
  if (set(inputPrice) && price(inputPrice) === undefined) throw invalid('输入价格须为非负数，或留空。');
  if (set(outputPrice) && price(outputPrice) === undefined) throw invalid('输出价格须为非负数，或留空。');
}

// Writes only Pi models.json fields: contextWindow, input, reasoning, thinkingLevelMap and cost. Null restores Pi's default.
function applyMetadata(model: Data, input: Data): Data {
  const next: Data = { ...model };
  if (Object.hasOwn(input, 'contextTokens')) {
    if (input.contextTokens === null) delete next.contextWindow;
    else next.contextWindow = input.contextTokens;
  }
  if (Object.hasOwn(input, 'imageInput')) {
    if (input.imageInput === null) delete next.input;
    else next.input = input.imageInput ? ['text', 'image'] : ['text'];
  }
  if (Object.hasOwn(input, 'efforts')) {
    const efforts = input.efforts as string[] | null;
    if (!efforts?.length) {
      if (efforts) next.reasoning = false;
      else delete next.reasoning;
      delete next.thinkingLevelMap;
    } else {
      const map: Data = { ...record(next.thinkingLevelMap) };
      for (const level of piEfforts) {
        const wanted = efforts.includes(level);
        if (mappedByDefault.has(level)) {
          if (!wanted) map[level] = null;
          else if (map[level] === null) delete map[level];
        } else if (!wanted) delete map[level];
        // Pi sends a mapped level's value to the provider. Keep a custom value, else send the level name.
        else if (typeof map[level] !== 'string') map[level] = level;
      }
      next.reasoning = true;
      if (Object.keys(map).length) next.thinkingLevelMap = map;
      else delete next.thinkingLevelMap;
    }
  }
  if (Object.hasOwn(input, 'inputPrice') || Object.hasOwn(input, 'outputPrice')) {
    const cost = record(next.cost);
    const pick = (field: 'inputPrice' | 'outputPrice', key: 'input' | 'output') =>
      Object.hasOwn(input, field) ? input[field] as number | null : price(cost?.[key]) ?? null;
    const inputCost = pick('inputPrice', 'input');
    const outputCost = pick('outputPrice', 'output');
    const cacheRead = price(cost?.cacheRead);
    const cacheWrite = price(cost?.cacheWrite);
    // Pi requires all four rates in a cost object and treats a missing cost as zero.
    if (inputCost === null && outputCost === null && !cacheRead && !cacheWrite && cost?.tiers === undefined) delete next.cost;
    else next.cost = { ...cost, input: inputCost ?? 0, output: outputCost ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
  }
  return next;
}

function probeVersion(protocol: ModelConnectionProtocol, cwd: string, executable?: HarnessExecutable): Promise<void> {
  const pi = protocol === openai;
  const failure = () => conflict(pi ? '保存连接需要可识别的 Pi 1.x。' : '保存网关需要可识别的 Claude Code 2.x。');
  const bin = executable ? executable(pi ? 'pi' : 'claude')
    : (pi ? process.env.PF_STATION_PI : process.env.PF_STATION_CLAUDE)?.trim() || (pi ? 'pi' : 'claude');
  if (!bin) return Promise.reject(failure());
  const env = { ...process.env };
  for (const key of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'CLAUDECODE']) delete env[key];
  return new Promise((yes, no) => {
    execFile(/[/\\]/.test(bin) ? resolve(bin) : bin, ['--version'], {
      cwd, env, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true,
    }, (err, stdout) => {
      // Same recognized majors as pi-web's harness write gate.
      const version = /^\s*(\d+)\.\d+\.\d+\b/.exec(stdout);
      if (!err && version?.[1] === (pi ? '1' : '2')) yes();
      else no(failure());
    });
  });
}

export function createModelConnections({ state, cwd, localFixtureOrigin, executable, modelReferences }: Config) {
  if (localFixtureOrigin && !/^http:\/\/127\.0\.0\.1:\d+$/.test(localFixtureOrigin)) throw new Error('Invalid model fixture origin');
  const checkDir = join(state, 'model-connections');
  const checkPath = join(checkDir, 'checks.json');
  const pathFor = (protocol: ModelConnectionProtocol) => protocol === openai ? piFile('models.json') : claudeFile('settings.json');
  const snapshot = (protocol: ModelConnectionProtocol) => readNative(pathFor(protocol), protocol === openai);
  const safeAddress = (raw: string) => {
    try { return normalizeAddress(raw, localFixtureOrigin) === raw; } catch { return false; }
  };

  function piRows(file: NativeFile): SavedConnection[] {
    const entries = configObject(file.value, 'providers');
    return Object.entries(entries).flatMap(([id, raw]) => {
      // Allocate IDs in our own namespace. A display name never aliases a reserved Pi auth/provider ID.
      const provider = record(raw);
      const saved = marker(provider?.[markerKey]);
      const ids = piModelIds(provider?.[markerKey]);
      const disabled = disabledModels(provider?.[markerKey]);
      if (!providerId.test(id) || !provider || !saved || !ids || !safeAddress(saved.address) ||
          exposesKey([saved.name, saved.address, ...ids, ...(disabled ?? []).map(model => model.id as string)], provider.apiKey)) return [];
      const nativeModels = Array.isArray(provider.models) ? provider.models.map(plainModel) : undefined;
      const hasApiKey = typeof provider.apiKey === 'string' && !!provider.apiKey;
      const ready = provider.api === openai && provider.baseUrl === saved.address && !!literalKey(provider.apiKey) &&
        !!disabled && !disabled.some(model => ids.includes(model.id as string)) &&
        nativeModels?.length === ids.length && nativeModels.every((model, index) => model?.id === ids[index]) &&
        provider.headers === undefined && provider.oauth === undefined;
      const models = [...ids.map((model, index) => modelRow(ready ? nativeModels![index]! : { id: model }, true, ready)),
        ...(disabled ?? []).map(model => modelRow(model, false, ready))];
      return [{ protocol: openai, id, marker: saved, hasApiKey, ready, models, disabled: ready ? disabled! : [], file }];
    });
  }

  function claudeRows(file: NativeFile): SavedConnection[] {
    const env = configObject(file.value, 'env');
    const saved = marker(file.value[markerKey]);
    if (!saved || !safeAddress(saved.address) || exposesKey([saved.name, saved.address, saved.modelId], env[tokenName])) return [];
    const hasApiKey = typeof env[tokenName] === 'string' && !!env[tokenName];
    const ready = env[baseUrlName] === saved.address && !!literalKey(env[tokenName]);
    const models = saved.modelId ? [{ id: saved.modelId, name: saved.modelId, enabled: true }] : [];
    return [{ protocol: anthropic, id: claudeId, marker: saved, hasApiKey, ready, models, disabled: [], file }];
  }

  function claudeWriteGate(file: NativeFile, existing: boolean) {
    const authConflict = (layer: Data, allowed: string[] = []) => {
      const env = configObject(layer, 'env');
      return Object.hasOwn(layer, 'apiKeyHelper') || claudeAuthKeys.some(key => !allowed.includes(key) && Object.hasOwn(env, key));
    };
    const managedPath = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32' ? 'C:\\ProgramData\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json';
    const shadowing = [managedPath, join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
    if (claudeAuthKeys.some(key => !!process.env[key]) || authConflict(file.value, existing ? [tokenName, baseUrlName] : []) ||
        shadowing.some(path => authConflict(readNative(path).value))) {
      throw conflict('Claude 的环境或原生配置已设置认证。请在原配置中管理，以免覆盖凭据。');
    }
  }

  function checks(): Data {
    try {
      const dir = lstatSync(checkDir);
      if (!dir.isDirectory() || realpathSync(checkDir) !== checkDir || (dir.mode & 0o077) !== 0) throw conflict('检测记录目录不是私密目录。');
      const file = lstatSync(checkPath, { throwIfNoEntry: false });
      if (file && (!file.isFile() || (file.mode & 0o077) !== 0)) throw conflict('检测记录文件不是私密文件。');
      return readNative(checkPath).value;
    } catch (error) {
      if (missing(error)) return {};
      throw error;
    }
  }

  function read(verify: () => void = () => {}): { connections: ModelConnection[] } {
    verify();
    const previous = checks();
    const rows = [...piRows(snapshot(openai)), ...claudeRows(snapshot(anthropic))];
    return { connections: rows.map(row => {
      const { id, protocol, file, marker: { name, address }, hasApiKey, ready, models } = row;
      const check = record(previous[id]);
      const lastCheck = check?.version === file.version ? text(check?.time, 32) : undefined;
      return {
        id, name, protocol, harness: protocol === openai ? 'pi' : 'claude', authentication: 'third-party', address,
        version: file.version, hasApiKey, ...(lastCheck ? { lastCheck } : {}),
        status: ready ? { label: '密钥已配置', tone: 'green' } : { label: '原生配置已变更', tone: 'amber' },
        models,
      };
    }) };
  }

  // Session defaults name a model by provider and ID. Pi falls back to its own default when none is saved.
  function refuseDefaultModel(provider: string, modelId: string) {
    let saved;
    try { saved = savedDefaultModel(state, 'pi'); }
    catch { throw conflict('无法读取新会话默认值，请稍后重试。'); }
    let native: Data = {};
    if (!saved) {
      try { native = readNative(piFile('settings.json'), true).value; }
      catch { /* Without readable Pi settings only the saved default is known. */ }
    }
    if (saved ? saved.provider === provider && saved.id === modelId : native.defaultProvider === provider && native.defaultModel === modelId) {
      throw conflict('此模型是新会话默认值。请先在「默认值」中改用其他模型，再停用。');
    }
  }

  // pf dispatches the tiers' and lanes' pi candidates, and the daemon refuses a pi model Pi no longer lists.
  async function refuseReferencedModel(provider: string, modelId: string) {
    const references = await modelReferences(provider, modelId);
    if (!references) throw conflict('无法读取能力档与 Workflow 的模型引用，请确认 pf 可用后重试。');
    if (references.length) {
      const shown = references.slice(0, 5).join('、') + (references.length > 5 ? ` 等 ${references.length} 处` : '');
      throw conflict(`此模型仍被以下位置引用：${shown}。请先在这些位置改用其他模型，再停用。`);
    }
  }

  // Writes one api_key credential in Pi's native auth.json. The key is never echoed or logged.
  async function writeProviderKey(input: Data, verify: () => void): Promise<ReturnType<typeof read>> {
    if (Object.keys(input).some(key => !['action', 'provider', 'apiKey'].includes(key))) throw invalid('连接请求包含不支持的字段。');
    const provider = typeof input.provider === 'string' && authProviderPattern.test(input.provider) ? input.provider : undefined;
    const apiKey = literalKey(input.apiKey);
    if (!provider) throw invalid('请选择有效的预设服务商。');
    if (!apiKey || exposesKey([provider], apiKey)) throw invalid('请输入有效的 API Key。');
    const path = piFile('auth.json');
    const changed = () => conflict('Pi 授权文件已变更或正在更新，请稍后重试。');
    read(verify);
    const before = readNative(path);
    await probeVersion(openai, cwd, executable);
    verify();
    const file = readNative(path);
    // Pi holds a proper-lockfile directory beside auth.json while it writes credentials.
    const locked = () => lstatSync(`${file.target}.lock`, { throwIfNoEntry: false }) !== undefined;
    if (before.target !== file.target || before.version !== file.version || locked()) throw changed();
    if (Object.hasOwn(file.value, provider) && record(file.value[provider])?.type !== 'api_key') {
      throw conflict('此服务商已使用其他方式授权，请在 Pi 中管理。');
    }
    mkdirSync(dirname(file.target), { recursive: true, mode: 0o700 });
    writePrivate(file.target, { ...file.value, [provider]: { type: 'api_key', key: apiKey } }, () => {
      verify();
      const latest = readNative(path);
      if (latest.target !== file.target || latest.version !== file.version || locked()) throw changed();
    });
    return read(verify);
  }

  async function write(input: Data, verify: () => void = () => {}): Promise<ReturnType<typeof read>> {
    verify();
    const { action, id, version } = input;
    if (action === 'set-provider-key') return writeProviderKey(input, verify);
    const authWrite = action === 'add' || action === 'edit';
    const modelWrite = action === 'add-model' || action === 'set-model-metadata' || action === 'set-model-enabled';
    if (!authWrite && !modelWrite && action !== 'test') throw invalid('不支持此连接操作。');
    const modelFields: Record<string, readonly string[]> = {
      'add-model': ['modelId', 'reasoning'], 'set-model-metadata': ['modelId', ...metadataFields], 'set-model-enabled': ['modelId', 'enabled'],
    };
    const fields = authWrite
      ? ['action', 'name', 'protocol', 'address', 'apiKey', 'modelId', ...(action === 'edit' ? ['id', 'version'] : [])]
      : ['action', 'id', 'version', ...(modelFields[action as string] ?? [])];
    if (Object.keys(input).some(key => !fields.includes(key))) throw invalid('连接请求包含不支持的字段。');
    if (action !== 'add' && ((id !== claudeId && (typeof id !== 'string' || !providerId.test(id))) || typeof version !== 'string')) {
      throw invalid('需要已保存的连接和配置版本。');
    }
    const protocol = action === 'add' ? input.protocol : id === claudeId ? anthropic : openai;
    if (!isProtocol(protocol) || (action === 'edit' && input.protocol !== protocol)) throw invalid('此连接不支持所选接口协议。');
    const name = authWrite ? text(input.name, 60) : undefined;
    const address = authWrite ? normalizeAddress(input.address, localFixtureOrigin) : undefined;
    const apiKey = literalKey(input.apiKey);
    const modelId = validModelId(input.modelId) ? input.modelId : undefined;
    const reasoning = typeof input.reasoning === 'boolean' ? input.reasoning : undefined;
    if (authWrite && !name) throw invalid('请输入不超过 60 个字符的显示名称。');
    if ((action === 'add' || Object.hasOwn(input, 'apiKey')) && !apiKey) throw invalid('请输入有效的 API Key。');
    if (protocol === anthropic && (input.modelId !== undefined || modelWrite)) {
      throw invalid('Claude 网关使用 Claude 原生模型目录。');
    }
    if ((modelWrite || Object.hasOwn(input, 'modelId')) && protocol === openai && !modelId) {
      throw invalid('请输入有效的模型 ID。');
    }
    if (Object.hasOwn(input, 'reasoning') && reasoning === undefined) throw invalid('模型推理支持必须使用布尔值。');
    if (action === 'set-model-enabled' && typeof input.enabled !== 'boolean') throw invalid('模型启用状态必须使用布尔值。');
    if (action === 'set-model-metadata' && protocol === openai) checkMetadata(input);
    if (exposesKey([name, address, modelId], apiKey)) throw invalid('显示字段不能包含 API Key。');
    // Read both projections before changing either native file so a pre-existing bad file cannot mask a successful save.
    read(verify);
    const before = snapshot(protocol);
    await probeVersion(protocol, cwd, executable);
    verify();
    const file = snapshot(protocol);
    if (before.target !== file.target || before.version !== file.version) throw conflict();
    const rows = protocol === openai ? piRows(file) : claudeRows(file);
    const selected = rows.find(row => row.id === id);
    if (action !== 'add' && (!selected || selected.file.version !== version)) throw conflict();
    if (protocol === anthropic) {
      if (action === 'add' && rows.length) throw conflict('工作站只支持一个 Claude 网关，请编辑现有连接。');
      claudeWriteGate(file, !!selected);
    }
    if (action === 'test') {
      if (!selected?.ready) throw conflict('已保存的连接与原生配置不一致，请重新配置。');
      mkdirSync(checkDir, { mode: 0o700, recursive: true });
      const previous = checks();
      writePrivate(checkPath, { ...previous, [selected.id]: { version, time: new Date().toISOString() } }, verify);
      return read(verify);
    }
    if (action === 'edit' && selected && !apiKey && (address !== selected.marker.address || !selected.ready)) {
      throw invalid('更换接口地址或修复原生配置时，请重新输入 API Key。');
    }
    if (protocol === openai) {
      const providers = configObject(file.value, 'providers');
      let key = selected?.id;
      if (!key) {
        do { key = `polyforge-${randomUUID()}`; } while (Object.hasOwn(providers, key));
      }
      const current = record(providers[key]);
      if (selected && !selected.ready) throw conflict('Pi provider 已在原生配置中变更，请先修复该配置。');
      const priorModels = Array.isArray(current?.models) ? current.models as Data[] : [];
      let models = priorModels;
      let disabled = selected?.disabled ?? [];
      const active = priorModels.find(model => model.id === modelId);
      const parked = disabled.find(model => model.id === modelId);
      if (action === 'set-model-metadata') {
        if (!active) throw conflict(parked ? '请先启用此模型，再修改参数。' : '此模型已不在连接中，请刷新后重试。');
        const next = applyMetadata(active, input);
        if (isDeepStrictEqual(next, active)) return read(verify);
        models = priorModels.map(row => row === active ? next : row);
      } else if (action === 'set-model-enabled') {
        if (!active && !parked) throw conflict('此模型已不在连接中，请刷新后重试。');
        if (Boolean(active) === input.enabled) return read(verify);
        if (active) {
          refuseDefaultModel(key, modelId!);
          await refuseReferencedModel(key, modelId!);
          models = priorModels.filter(row => row !== active);
          disabled = [...disabled, active];
        } else {
          models = [...priorModels, parked!];
          disabled = disabled.filter(row => row !== parked);
        }
      } else if (action === 'add-model') {
        if (active) return read(verify);
        // Adding a disabled model enables it again with its saved metadata.
        models = [...priorModels, parked ?? { id: modelId, ...(reasoning === undefined ? {} : { reasoning }) }];
        disabled = disabled.filter(row => row !== parked);
      } else if (modelId) {
        // Legacy edits replace the first model while preserving the remaining models and their metadata.
        const model = active ?? parked ?? { id: modelId };
        models = [model, ...priorModels.slice(1).filter(model => model.id !== modelId)];
        disabled = disabled.filter(row => row !== parked);
      }
      const modelIds = models.map(model => model.id as string);
      const auth = authWrite ? { name: name!, address: address! } : selected!.marker;
      const display = [auth.name, auth.address, ...modelIds, ...disabled.map(model => model.id as string)];
      if (exposesKey(display, current?.apiKey) || exposesKey(display, apiKey)) throw invalid('显示字段不能包含 API Key。');
      const authFields = authWrite ? { name, baseUrl: address, api: openai, apiKey: apiKey ?? current?.apiKey } : {};
      // Keep unrelated marker fields. The legacy single-model field is replaced by modelIds.
      const { modelId: _legacy, disabledModels: _parked, ...extra } = record(current?.[markerKey]) ?? {};
      providers[key] = { ...current, ...authFields, models, [markerKey]: { ...extra, name: auth.name, address: auth.address, modelIds,
        ...(disabled.length ? { disabledModels: disabled } : {}) } };
      file.value.providers = providers;
    } else {
      const env = configObject(file.value, 'env');
      if (selected && !apiKey && exposesKey([name, address], env[tokenName])) throw invalid('显示字段不能包含 API Key。');
      env[tokenName] = apiKey ?? env[tokenName];
      env[baseUrlName] = address;
      file.value.env = env;
      file.value[markerKey] = { name, address };
    }
    mkdirSync(dirname(file.target), { recursive: true, mode: 0o700 });
    writePrivate(file.target, file.value, () => {
      verify();
      const latest = snapshot(protocol);
      if (latest.target !== file.target || latest.version !== file.version) throw conflict();
    });
    return read(verify);
  }

  return { read, write };
}
