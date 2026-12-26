import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object as record, piEfforts } from '@polyforge/contract';
import { claudeSignInEnv } from '@polyforge/contract/host';
import { PfError, readCapped } from '@polyforge/kernel';
import { savedDefaultModel } from './session-defaults.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';

// A connection write may carry a batch of models picked from a gateway's list; a probe carries one key.
export const maxModelConnectionsRequestBytes = 64 * 1024;
export const maxModelProbeRequestBytes = 8 * 1024;
type Data = Record<string, unknown>;
type ModelConnectionHarness = 'pi' | 'claude';
/** Pi models.json `api` of a managed provider; Claude Code's gateway only speaks anthropic-messages. */
type ModelConnectionProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';
type ModelConnectionRef = { id: string; version: string };
/** One entry of a gateway's model list; absent fields were not reported. */
export type GatewayModel = { id: string; name?: string; contextTokens?: number; imageInput?: boolean };
/** Values configured in Pi's models.json entry (absent = Pi's default). */
type ConnectionModel = {
  id: string; name: string; enabled: boolean; reasoning?: boolean; efforts?: string[];
  contextTokens?: number; imageInput?: boolean; inputPrice?: number; outputPrice?: number;
};
export type ModelConnection = ModelConnectionRef & {
  name: string;
  protocol: ModelConnectionProtocol;
  harness: ModelConnectionHarness;
  authentication: 'third-party';
  address: string;
  hasApiKey: boolean;
  status: { label: string; tone: 'green' | 'amber' };
  lastCheck?: string;
  models: ConnectionModel[];
};

type Marker = { name: string; address: string; modelId?: string };
export type NativeFile = { path: string; target: string; version: string; value: Data };
/** `key`: the saved literal key, for the host's own requests to the gateway; never returned. */
type SavedConnection = { harness: ModelConnectionHarness; protocol: ModelConnectionProtocol; id: string; marker: Marker; ready: boolean;
  hasApiKey: boolean; key?: string; models: ModelConnection['models']; disabled: Data[]; file: NativeFile };
type Config = {
  minimumHarnessVersions: Readonly<Record<ModelConnectionHarness, string>>;
  /** `ready`: whether the Pi or Claude Code a write is for answers a supported release (harnesses.ts). */
  state: string; cwd: string; localFixtureOrigin?: string; ready: (harness: ModelConnectionHarness) => Promise<boolean>;
  /**
   * The capability tiers and lane steps naming each of one provider's Pi models, by model ID, from one pf read
   * (settings-service modelReferences); undefined when unreadable.
   */
  modelReferences: (provider: string, modelIds: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]> | undefined>;
};

const completions = 'openai-completions';
const anthropic = 'anthropic-messages';
const protocols: readonly ModelConnectionProtocol[] = [completions, 'openai-responses', anthropic];
const claudeId = 'claude-gateway';
export const markerKey = 'polyforgeConnection';
const providerId = /^polyforge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tokenName = 'ANTHROPIC_AUTH_TOKEN';
const baseUrlName = 'ANTHROPIC_BASE_URL';
const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/;
// Pi's auth.json key for a built-in provider. The managed namespace stays in models.json.
const authProviderPattern = /^(?!polyforge-)[a-z][a-z0-9-]{0,63}$/;
const metadataFields = ['contextTokens', 'imageInput', 'efforts', 'inputPrice', 'outputPrice'] as const;
// The fields each connection action accepts besides `action` (set-provider-key checks its own).
const actionFields = new Map<string, readonly string[]>([
  ['add', ['harness', 'name', 'protocol', 'address', 'apiKey', 'keyRef', 'models']],
  ['edit', ['id', 'version', 'name', 'protocol', 'address', 'apiKey']],
  ['test', ['id', 'version']],
  ['remove', ['id', 'version']],
  ['set-models', ['id', 'version', 'add', 'remove']],
  ['set-model-metadata', ['id', 'version', 'modelId', ...metadataFields]],
  ['set-model-enabled', ['id', 'version', 'modelId', 'enabled']],
]);
// Pi maps unmapped levels through high to the provider default; xhigh and max need an explicit value.
const mappedByDefault = new Set(['off', 'minimal', 'low', 'medium', 'high']);
const maxNativeBytes = 4 * 1024 * 1024;
const maxContextTokens = 100_000_000;
const maxPrice = 1_000_000;
// One add or set-models names at most this many models (each way).
const maxPicks = 500;
const pickFields = ['id', 'contextTokens', 'imageInput'];
// A gateway's model list: one deadline for every page, a bounded body per page, a bounded list.
const gatewaySeconds = 15;
const maxListBytes = 8 * 1024 * 1024;
const maxListModels = 5000;
const maxListPages = 10;
const anthropicVersion = '2023-06-01';
// A probed key waits in host memory for the add that follows; the page never sends it twice.
const keyRefMs = 15 * 60_000;
const maxKeyRefs = 32;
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
const conflict = (message = '连接配置已变更，请刷新后重试。') => new PfError('HTTP-409', message);
const invalid = (message: string) => new PfError('HTTP-400', message);

function isProtocol(value: unknown): value is ModelConnectionProtocol {
  return protocols.includes(value as ModelConnectionProtocol);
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

export function readNative(path: string, jsonc = false): NativeFile {
  const unreadable = () => conflict('无法读取原生配置，请检查文件格式和权限。');
  let target = path;
  try {
    try { lstatSync(path); }
    catch (error) {
      if (missing(error)) return { path, target, version: 'missing', value: {} };
      throw error;
    }
    // Match pi-web's write-through behavior for operator-managed dotfile symlinks.
    target = realpathSync(path);
    const file = readSmallFile(target, maxNativeBytes);
    if (file.kind === 'not-file' || file.kind === 'too-large') throw conflict('原生配置文件类型或大小不受支持。');
    if (file.kind !== 'file') throw unreadable();
    const value = parseNative(file.bytes.toString('utf8'), jsonc);
    if (file.changed) throw conflict();
    // An opaque file revision contains no digest of credential material.
    const { dev, ino, ctimeNs, mtimeNs, size } = file.stat;
    const version = createHash('sha256').update(`${dev}:${ino}:${ctimeNs}:${mtimeNs}:${size}`).digest('hex');
    return { path, target, version, value };
  } catch (error) {
    if (error instanceof PfError) throw error;
    throw unreadable();
  }
}

/** Replaces `path` with `value` as JSON (0600, renamed into place); `verify` runs just before the rename. */
export function writePrivate(path: string, value: Data, verify: () => void): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, { beforeRename: verify });
}

export function configObject(value: Data, key: string): Data {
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
  const error = () => invalid('请输入 HTTP(S) 公网接口地址，不含凭据或参数。');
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
  // Transition: dev.22 and earlier write and read the single `modelId`; reading it keeps their connections across a
  // rollback. Delete with a one-time marker migration before the v0.3.0 release, once rolling back to ≤0.3.0-dev.22 is
  // past the supported rollback horizon.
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

function batch(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalid('模型列表格式无效。');
  if (value.length > maxPicks) throw invalid(`一次最多添加或移除 ${maxPicks} 个模型。`);
  return value;
}

/** Picked models as new models.json entries, the metadata the list reported prefilled; a repeated ID counts once. */
function modelPicks(value: unknown): Data[] {
  const picks = new Map<string, Data>();
  for (const entry of batch(value)) {
    const pick = record(entry);
    if (!pick || !validModelId(pick.id) || Object.keys(pick).some(key => !pickFields.includes(key)) ||
        (pick.contextTokens !== undefined && !positive(pick.contextTokens)) ||
        (pick.imageInput !== undefined && typeof pick.imageInput !== 'boolean')) throw invalid('请选择有效的模型。');
    if (picks.has(pick.id)) continue;
    const { contextTokens, imageInput } = pick;
    picks.set(pick.id, applyMetadata({ id: pick.id }, {
      ...(contextTokens === undefined ? {} : { contextTokens }), ...(imageInput === undefined ? {} : { imageInput }) }));
  }
  return [...picks.values()];
}

function removalIds(value: unknown): string[] {
  const ids = batch(value);
  if (!ids.every(validModelId)) throw invalid('请选择有效的模型。');
  return [...new Set(ids)];
}

const gatewayError = (message: string) => new PfError('HTTP-502', message);

function gatewayStatus(status: number): string {
  if (status === 401 || status === 403) return `网关拒绝了 API Key（HTTP ${status}）。`;
  if (status === 404) return '网关没有模型列表接口（HTTP 404），请检查地址与协议。';
  return `网关返回了 HTTP ${status}。`;
}

// A transport failure's reason (undici puts it in `cause`). The key is scrubbed in case a future error quotes a header.
function unreachable(error: unknown, key: string): PfError {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const detail = cause instanceof Error ? cause.message : error instanceof Error ? error.message : '';
  const reason = /redirect/i.test(detail) ? '网关要求重定向，请填写最终的接口地址' : code ?? (detail.slice(0, 160) || '网络错误');
  return gatewayError(`无法连接网关：${reason.split(key).join('***')}。`);
}

async function readBounded(response: Response): Promise<string> {
  const body = await readCapped(response.body, maxListBytes);
  if (!body) throw gatewayError('网关返回的模型列表超过 8 MB。');
  return body.toString('utf8');
}

function firstPositive(...values: unknown[]): number | undefined {
  for (const value of values) {
    const count = positive(value);
    if (count) return count;
  }
}

function acceptsImages(...lists: unknown[]): boolean | undefined {
  for (const list of lists) if (Array.isArray(list) && list.every(item => typeof item === 'string')) return list.includes('image');
}

// OpenAI-style lists carry `id` only; OpenRouter adds context_length and architecture; Anthropic adds display_name and
// max_input_tokens. An ID Pi could not store is dropped.
function gatewayModel(entry: unknown): GatewayModel | undefined {
  const row = record(entry);
  if (!row || !validModelId(row.id)) return;
  const name = text(row.name, 200) ?? text(row.display_name, 200);
  const contextTokens = firstPositive(row.context_length, row.context_window, row.max_input_tokens,
    record(row.top_provider)?.context_length);
  const imageInput = acceptsImages(record(row.architecture)?.input_modalities, row.input_modalities, record(row.modalities)?.input);
  return { id: row.id, ...(name ? { name } : {}), ...(contextTokens ? { contextTokens } : {}),
    ...(imageInput === undefined ? {} : { imageInput }) };
}

// `{data: [...]}` or a bare array. Anthropic pages on with has_more and last_id.
function listPage(value: unknown): { entries: unknown[]; next?: string } | undefined {
  if (Array.isArray(value)) return { entries: value };
  const body = record(value);
  if (!body || !Array.isArray(body.data)) return;
  const last = typeof body.last_id === 'string' ? body.last_id : record(body.data.at(-1))?.id;
  return { entries: body.data, ...(body.has_more === true && typeof last === 'string' && last ? { next: last } : {}) };
}

/**
 * Reads a gateway's model list as the harness will call it: OpenAI protocols GET {base}/models with a Bearer key; Anthropic
 * GET {base}/v1/models (the SDK appends /v1), Pi with x-api-key, Claude Code with its ANTHROPIC_AUTH_TOKEN as Bearer.
 */
async function listGatewayModels(harness: ModelConnectionHarness, protocol: ModelConnectionProtocol, address: string,
  key: string): Promise<GatewayModel[]> {
  const messages = protocol === anthropic;
  const url = messages ? `${address}/v1/models` : `${address}/models`;
  const headers: Record<string, string> = { accept: 'application/json',
    ...(!messages || harness === 'claude' ? { authorization: `Bearer ${key}` } : { 'x-api-key': key }),
    ...(messages ? { 'anthropic-version': anthropicVersion } : {}) };
  const signal = AbortSignal.timeout(gatewaySeconds * 1000);
  const found = new Map<string, GatewayModel>();
  let after: string | undefined;
  try {
    for (let page = 0; page < maxListPages && found.size < maxListModels; page++) {
      const target = after ? `${url}?after_id=${encodeURIComponent(after)}&limit=1000` : url;
      const response = await fetch(target, { headers, signal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw gatewayError(gatewayStatus(response.status));
      }
      const body = await readBounded(response);
      let list: ReturnType<typeof listPage>;
      try { list = listPage(JSON.parse(body)); } catch { /* not JSON */ }
      if (!list) throw gatewayError('网关返回的模型列表无法识别。');
      for (const entry of list.entries) {
        const model = gatewayModel(entry);
        if (model && !found.has(model.id)) found.set(model.id, model);
        if (found.size >= maxListModels) break;
      }
      if (!list.next || list.next === after) break;
      after = list.next;
    }
  } catch (error) {
    if (error instanceof PfError) throw error;
    if (signal.aborted) throw gatewayError(`网关 ${gatewaySeconds} 秒内未响应。`);
    throw unreachable(error, key);
  }
  return [...found.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The gateway in Claude Code's settings and whether its key is saved; undefined without one, or when the file cannot be read. */
export function claudeGateway(): { name: string; ready: boolean } | undefined {
  try {
    const { value } = readNative(claudeFile('settings.json'));
    const saved = marker(value[markerKey]);
    return saved && { name: saved.name, ready: gatewayKey(value, saved) !== undefined };
  } catch { return undefined; }
}

/** The key saved for `saved`; undefined once the file's own pair is another. */
function gatewayKey(settings: Data, saved: Marker): string | undefined {
  const env = configObject(settings, 'env');
  return env[baseUrlName] === saved.address ? literalKey(env[tokenName]) : undefined;
}

export function createModelConnections({ state, cwd, localFixtureOrigin, ready, minimumHarnessVersions, modelReferences }: Config) {
  if (localFixtureOrigin && !/^http:\/\/127\.0\.0\.1:\d+$/.test(localFixtureOrigin)) throw new Error('Invalid model fixture origin');
  const checkDir = join(state, 'model-connections');
  const checkPath = join(checkDir, 'checks.json');
  const pathFor = (harness: ModelConnectionHarness) => harness === 'pi' ? piFile('models.json') : claudeFile('settings.json');
  const snapshot = (harness: ModelConnectionHarness) => readNative(pathFor(harness), harness === 'pi');
  const safeAddress = (raw: string) => {
    try { return normalizeAddress(raw, localFixtureOrigin) === raw; } catch { return false; }
  };
  // Every write but a removal needs the harness to answer a supported release (harnesses.ts minimumHarnessVersions).
  async function requireSupported(harness: ModelConnectionHarness) {
    if (await ready(harness)) return;
    throw conflict(harness === 'pi' ? `保存连接需要 Pi 1.x（不低于 ${minimumHarnessVersions.pi}）。`
      : `保存网关需要 Claude Code 2.x（不低于 ${minimumHarnessVersions.claude}）。`);
  }
  // Probed keys by handle; Map order is age order.
  const keyRefs = new Map<string, { key: string; address: string; expires: number }>();

  function keepKey(key: string, address: string): string {
    const now = Date.now();
    for (const [ref, held] of keyRefs) if (held.expires <= now) keyRefs.delete(ref);
    while (keyRefs.size >= maxKeyRefs) keyRefs.delete(keyRefs.keys().next().value!);
    const ref = randomUUID();
    keyRefs.set(ref, { key, address, expires: now + keyRefMs });
    return ref;
  }

  // A handle only stands for the key at the address it was probed with.
  function heldKey(ref: unknown, address: string): string {
    const held = typeof ref === 'string' ? keyRefs.get(ref) : undefined;
    if (!held || held.expires <= Date.now() || held.address !== address) throw invalid('请重新输入 API Key。');
    return held.key;
  }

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
      const key = literalKey(provider.apiKey);
      const ready = isProtocol(provider.api) && provider.baseUrl === saved.address && !!key &&
        !!disabled && !disabled.some(model => ids.includes(model.id as string)) &&
        nativeModels?.length === ids.length && nativeModels.every((model, index) => model?.id === ids[index]) &&
        provider.headers === undefined && provider.oauth === undefined;
      const models = [...ids.map((model, index) => modelRow(ready ? nativeModels![index]! : { id: model }, true, ready)),
        ...(disabled ?? []).map(model => modelRow(model, false, ready))];
      // An api Pi was given elsewhere reads as the default protocol; the row is amber until fixed in Pi's config.
      const protocol = isProtocol(provider.api) ? provider.api : completions;
      return [{ harness: 'pi', protocol, id, marker: saved, hasApiKey, ...(key ? { key } : {}), ready, models,
        disabled: ready ? disabled! : [], file }];
    });
  }

  function claudeRows(file: NativeFile): SavedConnection[] {
    const env = configObject(file.value, 'env');
    const saved = marker(file.value[markerKey]);
    if (!saved || !safeAddress(saved.address) || exposesKey([saved.name, saved.address, saved.modelId], env[tokenName])) return [];
    const hasApiKey = typeof env[tokenName] === 'string' && !!env[tokenName];
    const key = literalKey(env[tokenName]);
    const ready = gatewayKey(file.value, saved) !== undefined;
    const models = saved.modelId ? [{ id: saved.modelId, name: saved.modelId, enabled: true }] : [];
    return [{ harness: 'claude', protocol: anthropic, id: claudeId, marker: saved, hasApiKey, ...(key ? { key } : {}), ready, models,
      disabled: [], file }];
  }

  function claudeWriteGate(file: NativeFile, existing: boolean) {
    const authConflict = (layer: Data, allowed: string[] = []) => {
      const env = configObject(layer, 'env');
      return Object.hasOwn(layer, 'apiKeyHelper') || claudeSignInEnv.some(key => !allowed.includes(key) && Object.hasOwn(env, key));
    };
    const managedPath = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32' ? 'C:\\ProgramData\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json';
    const shadowing = [managedPath, join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
    if (claudeSignInEnv.some(key => !!process.env[key]) || authConflict(file.value, existing ? [tokenName, baseUrlName] : []) ||
        // A host whose folder is the user's home has Claude Code's own file among them.
        shadowing.map(path => readNative(path)).some(({ target, value }) => target !== file.target && authConflict(value))) {
      throw conflict('Claude 已在环境或原生配置中设置认证，请在原处管理。');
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
    const rows = [...piRows(snapshot('pi')), ...claudeRows(snapshot('claude'))];
    return { connections: rows.map(row => {
      const { id, harness, protocol, file, marker: { name, address }, hasApiKey, ready, models } = row;
      const check = record(previous[id]);
      const lastCheck = check?.version === file.version ? text(check?.time, 32) : undefined;
      return {
        id, name, protocol, harness, authentication: 'third-party', address,
        version: file.version, hasApiKey, ...(lastCheck ? { lastCheck } : {}),
        status: ready ? { label: '密钥已配置', tone: 'green' } : { label: '原生配置已变更', tone: 'amber' },
        models,
      };
    }) };
  }

  // Session defaults name a model by provider and ID. Pi falls back to its own default when none is saved.
  // `subject` names the model when a batch removes several.
  function refuseDefaultModel(provider: string, modelId: string, subject = '此模型') {
    let saved;
    try { saved = savedDefaultModel(state, 'pi'); }
    catch { throw conflict('无法读取新会话默认值，请稍后重试。'); }
    let native: Data = {};
    if (!saved) {
      try { native = readNative(piFile('settings.json'), true).value; }
      catch { /* Without readable Pi settings only the saved default is known. */ }
    }
    if (saved ? saved.provider === provider && saved.id === modelId : native.defaultProvider === provider && native.defaultModel === modelId) {
      throw conflict(`${subject}是新会话默认值，请先在「默认值」中改用其他模型。`);
    }
  }

  // pf dispatches the tiers' and lanes' pi candidates, and the daemon refuses a pi model Pi has delisted.
  // One pf read answers for every model a write takes out.
  const unreadableReferences = () => conflict('无法读取主机默认回退链与工作流的模型引用，请稍后重试。');
  async function referencesOf(provider: string, modelIds: readonly string[]) {
    const references = await modelReferences(provider, modelIds);
    if (!references) throw unreadableReferences();
    return references;
  }

  function refuseReferencedModel(found: ReadonlyMap<string, readonly string[]>, modelId: string, subject = '此模型') {
    const references = found.get(modelId);
    if (!references) throw unreadableReferences();
    if (references.length) {
      const shown = references.slice(0, 5).join('、') + (references.length > 5 ? ` 等 ${references.length} 处` : '');
      throw conflict(`${subject}仍被引用：${shown}。请先改用其他模型。`);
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
    await requireSupported('pi');
    verify();
    const file = readNative(path);
    // Pi holds a proper-lockfile directory beside auth.json while it writes credentials.
    const locked = () => lstatSync(`${file.target}.lock`, { throwIfNoEntry: false }) !== undefined;
    if (before.target !== file.target || before.version !== file.version || locked()) throw changed();
    if (Object.hasOwn(file.value, provider) && record(file.value[provider])?.type !== 'api_key') {
      throw conflict('此服务商已用其他方式授权，请在 Pi 中管理。');
    }
    mkdirSync(dirname(file.target), { recursive: true, mode: 0o700 });
    writePrivate(file.target, { ...file.value, [provider]: { type: 'api_key', key: apiKey } }, () => {
      verify();
      const latest = readNative(path);
      if (latest.target !== file.target || latest.version !== file.version || locked()) throw changed();
    });
    return read(verify);
  }

  /**
   * Takes a saved connection out of its native file: a Pi provider entry with its marker, or the Claude gateway's env
   * pair and marker (an env left empty goes too). A Pi connection stays while one of the models Pi lists under it is the
   * new-session default or named by a capability tier or lane step, as a removed model does; the Claude gateway's
   * models are Claude's own catalog and stay usable through its login.
   */
  async function removeConnection(selected: SavedConnection, file: NativeFile, verify: () => void): Promise<ReturnType<typeof read>> {
    if (selected.harness === 'pi') {
      const providers = configObject(file.value, 'providers');
      const native = record(providers[selected.id])?.models;
      // Pi lists the entry's own models, which an amber row's marker may not name.
      const listed = Array.isArray(native) ? native.flatMap(model => validModelId(record(model)?.id) ? [record(model)!.id as string] : []) : [];
      const modelIds = [...new Set([...selected.models.filter(model => model.enabled).map(model => model.id), ...listed])];
      for (const modelId of modelIds) refuseDefaultModel(selected.id, modelId, `模型「${modelId}」`);
      if (modelIds.length) {
        const references = await referencesOf(selected.id, modelIds);
        for (const modelId of modelIds) refuseReferencedModel(references, modelId, `模型「${modelId}」`);
      }
      delete providers[selected.id];
      file.value.providers = providers;
    } else {
      const { [tokenName]: _token, [baseUrlName]: _address, ...env } = configObject(file.value, 'env');
      if (Object.keys(env).length) file.value.env = env;
      else delete file.value.env;
      delete file.value[markerKey];
    }
    writePrivate(file.target, file.value, () => {
      verify();
      const latest = snapshot(selected.harness);
      if (latest.target !== file.target || latest.version !== file.version) throw conflict();
    });
    return read(verify);
  }

  async function write(input: Data, verify: () => void = () => {}): Promise<ReturnType<typeof read>> {
    verify();
    const { action, id, version } = input;
    if (action === 'set-provider-key') return writeProviderKey(input, verify);
    const fields = typeof action === 'string' ? actionFields.get(action) : undefined;
    if (!fields) throw invalid('不支持此连接操作。');
    if (Object.keys(input).some(key => key !== 'action' && !fields.includes(key))) throw invalid('连接请求包含不支持的字段。');
    const adding = action === 'add';
    const authWrite = adding || action === 'edit';
    const modelEdit = action === 'set-model-metadata' || action === 'set-model-enabled';
    if (!adding && ((id !== claudeId && (typeof id !== 'string' || !providerId.test(id))) || typeof version !== 'string')) {
      throw invalid('需要已保存的连接和配置版本。');
    }
    const harness = adding ? input.harness : id === claudeId ? 'claude' : 'pi';
    if (harness !== 'pi' && harness !== 'claude') throw invalid('请选择 Pi 或 Claude Code。');
    const pi = harness === 'pi';
    const protocol = authWrite ? input.protocol : undefined;
    if (authWrite && (!isProtocol(protocol) || (!pi && protocol !== anthropic))) throw invalid('此连接不支持所选接口协议。');
    const name = authWrite ? text(input.name, 60) : undefined;
    const address = authWrite ? normalizeAddress(input.address, localFixtureOrigin) : undefined;
    if (authWrite && !name) throw invalid('请输入不超过 60 个字符的显示名称。');
    const keyRef = adding && Object.hasOwn(input, 'keyRef') ? input.keyRef : undefined;
    if (keyRef !== undefined && Object.hasOwn(input, 'apiKey')) throw invalid('API Key 只能直接提供或引用其一。');
    const apiKey = keyRef === undefined ? literalKey(input.apiKey) : heldKey(keyRef, address!);
    if ((adding || Object.hasOwn(input, 'apiKey')) && !apiKey) throw invalid('请输入有效的 API Key。');
    const picks = input[adding ? 'models' : 'add'] === undefined ? [] : modelPicks(input[adding ? 'models' : 'add']);
    const removals = input.remove === undefined ? [] : removalIds(input.remove);
    if (!pi && (input.models !== undefined || action === 'set-models' || modelEdit)) throw invalid('Claude 网关使用 Claude 原生模型目录。');
    if (action === 'set-models' && !picks.length && !removals.length) throw invalid('请选择要添加或移除的模型。');
    if (picks.some(pick => removals.includes(pick.id as string))) throw invalid('同一模型不能同时添加和移除。');
    const modelId = modelEdit && validModelId(input.modelId) ? input.modelId : undefined;
    if (modelEdit && !modelId) throw invalid('请输入有效的模型 ID。');
    if (action === 'set-model-enabled' && typeof input.enabled !== 'boolean') throw invalid('模型启用状态必须使用布尔值。');
    if (action === 'set-model-metadata') checkMetadata(input);
    if (exposesKey([name, address, modelId, ...picks.map(pick => pick.id as string)], apiKey)) throw invalid('显示字段不能包含 API Key。');
    // Read both projections before changing either native file so a pre-existing bad file cannot mask a successful save.
    read(verify);
    const before = snapshot(harness);
    // Removing writes no field of a harness's own; it needs no recognized version, nor a harness at all.
    if (action !== 'remove') await requireSupported(harness);
    verify();
    const file = snapshot(harness);
    if (before.target !== file.target || before.version !== file.version) throw conflict();
    const rows = pi ? piRows(file) : claudeRows(file);
    const selected = rows.find(row => row.id === id);
    if (!adding && (!selected || selected.file.version !== version)) throw conflict();
    if (action === 'remove') return removeConnection(selected!, file, verify);
    if (!pi) {
      if (adding && rows.length) throw conflict('主机只支持一个 Claude 网关，请编辑现有连接。');
      claudeWriteGate(file, !!selected);
    }
    if (action === 'test') {
      if (!selected?.ready || !selected.key) throw conflict('已保存的连接与原生配置不一致，请重新配置。');
      // A check is a real request with the saved key; only a readable model list records it.
      await listGatewayModels(harness, selected.protocol, selected.marker.address, selected.key);
      verify();
      mkdirSync(checkDir, { mode: 0o700, recursive: true });
      const previous = checks();
      writePrivate(checkPath, { ...previous, [selected.id]: { version, time: new Date().toISOString() } }, verify);
      return read(verify);
    }
    // A Pi connection changed in Pi's own config is repaired there: a key typed here cannot undo that.
    if (pi && selected && !selected.ready) throw conflict('此连接已在 Pi 配置中被改动，请先修复。');
    if (action === 'edit' && selected && !apiKey && (address !== selected.marker.address || !selected.ready)) {
      throw invalid('更换接口地址或修复原生配置时，请重新输入 API Key。');
    }
    if (pi) {
      const providers = configObject(file.value, 'providers');
      let key = selected?.id;
      if (!key) {
        do { key = `polyforge-${randomUUID()}`; } while (Object.hasOwn(providers, key));
      }
      const current = record(providers[key]);
      const priorModels = Array.isArray(current?.models) ? current.models as Data[] : [];
      const priorDisabled = selected?.disabled ?? [];
      let models = adding ? picks : priorModels;
      let disabled = priorDisabled;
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
          refuseReferencedModel(await referencesOf(key, [modelId!]), modelId!);
          models = priorModels.filter(row => row !== active);
          disabled = [...disabled, active];
        } else {
          models = [...priorModels, parked!];
          disabled = disabled.filter(row => row !== parked);
        }
      } else if (action === 'set-models') {
        // Removals are checked in order and the first refusal stops the write. The enabled ones share one pf read,
        // taken where the first of them reaches the reference check.
        const enabledRemovals = removals.filter(removed => models.some(model => model.id === removed));
        let references: ReadonlyMap<string, readonly string[]> | undefined;
        for (const removed of removals) {
          const enabled = models.find(model => model.id === removed);
          if (!enabled) {
            disabled = disabled.filter(model => model.id !== removed);
            continue;
          }
          refuseDefaultModel(key, removed, `模型「${removed}」`);
          references ??= await referencesOf(key, enabledRemovals);
          refuseReferencedModel(references, removed, `模型「${removed}」`);
          models = models.filter(model => model !== enabled);
        }
        for (const pick of picks) {
          if (models.some(model => model.id === pick.id)) continue;
          // A disabled model comes back with the parameters it had, not the list's.
          const restored = disabled.find(model => model.id === pick.id);
          models = [...models, restored ?? pick];
          disabled = disabled.filter(model => model !== restored);
        }
        if (isDeepStrictEqual(models, priorModels) && isDeepStrictEqual(disabled, priorDisabled)) return read(verify);
      }
      const modelIds = models.map(model => model.id as string);
      const auth = authWrite ? { name: name!, address: address! } : selected!.marker;
      const display = [auth.name, auth.address, ...modelIds, ...disabled.map(model => model.id as string)];
      if (exposesKey(display, current?.apiKey) || exposesKey(display, apiKey)) throw invalid('显示字段不能包含 API Key。');
      const authFields = authWrite ? { name, baseUrl: address, api: protocol, apiKey: apiKey ?? current?.apiKey } : {};
      // Keep unrelated marker fields. The single-model field is replaced by modelIds.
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
      const latest = snapshot(harness);
      if (latest.target !== file.target || latest.version !== file.version) throw conflict();
    });
    // The handle stood for one add; a failed add keeps it for a retry until it expires.
    if (typeof keyRef === 'string') keyRefs.delete(keyRef);
    return read(verify);
  }

  /**
   * Reads a gateway's model list for a Pi connection. A new one sends {protocol, address, apiKey} and gets a `keyRef` its
   * add sends instead of the key; a saved one sends {id, version, protocol?, address?} and the saved key is used, never
   * for another address.
   */
  async function probe(input: Data, verify: () => void = () => {}): Promise<{ models: GatewayModel[]; keyRef?: string }> {
    verify();
    if (!Object.hasOwn(input, 'id')) {
      if (Object.keys(input).some(key => !['protocol', 'address', 'apiKey'].includes(key))) throw invalid('连接请求包含不支持的字段。');
      if (!isProtocol(input.protocol)) throw invalid('此连接不支持所选接口协议。');
      const address = normalizeAddress(input.address, localFixtureOrigin);
      const apiKey = literalKey(input.apiKey);
      if (!apiKey) throw invalid('请输入有效的 API Key。');
      if (exposesKey([address], apiKey)) throw invalid('显示字段不能包含 API Key。');
      const models = await listGatewayModels('pi', input.protocol, address, apiKey);
      verify();
      return { models, keyRef: keepKey(apiKey, address) };
    }
    if (Object.keys(input).some(key => !['id', 'version', 'protocol', 'address'].includes(key))) throw invalid('连接请求包含不支持的字段。');
    const { id, version } = input;
    if (id === claudeId) throw invalid('Claude 网关使用 Claude 原生模型目录。');
    if (typeof id !== 'string' || !providerId.test(id) || typeof version !== 'string') throw invalid('需要已保存的连接和配置版本。');
    if (input.protocol !== undefined && !isProtocol(input.protocol)) throw invalid('此连接不支持所选接口协议。');
    const address = input.address === undefined ? undefined : normalizeAddress(input.address, localFixtureOrigin);
    const selected = piRows(snapshot('pi')).find(row => row.id === id);
    if (!selected || selected.file.version !== version) throw conflict();
    if (address !== undefined && address !== selected.marker.address) throw invalid('更换接口地址后请重新输入 API Key。');
    if (!selected.ready || !selected.key) throw conflict('已保存的连接与原生配置不一致，请重新配置。');
    const models = await listGatewayModels('pi', (input.protocol ?? selected.protocol) as ModelConnectionProtocol,
      selected.marker.address, selected.key);
    verify();
    return { models };
  }

  return { read, write, probe };
}
