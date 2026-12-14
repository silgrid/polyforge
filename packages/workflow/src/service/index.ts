import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import type { LaneEntry, LaneVersion } from '@polyforge/contract';
import { at, writeAsync } from '@polyforge/kernel';
import { join } from 'node:path';
import { formatLane, splitLane, laneName, parseHeader, relativeFile, validateHeader, type LaneFiles, type LanePin } from '../model/header.ts';

export type WorkflowOptions = {
  factory: string;
  workspace: string;
  version: number;
  factoryAt?(version: number): string | undefined;
  registry?: LaneRegistry;
};

export interface LaneRegistry {
  list(): Promise<LaneVersion[]>;
  archive(name: string, version: number): Promise<LaneFiles>;
  publish(name: string, files: LaneFiles): Promise<LaneVersion>;
  install(name: string, version: number): Promise<void>;
}

export function laneRegistry(hub: { doRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> }, project: string): LaneRegistry {
  const path = '/api/v1/workflows';
  const versions = (name: string) => `${path}/${encodeURIComponent(name)}/versions`;
  async function request(method: string, url: string, body?: unknown) {
    const raw = await hub.doRaw(method, url, body);
    if (!raw) throw new Error('AIHub 注册表无响应');
    return JSON.parse(raw.toString());
  }
  return {
    list: () => request('GET', path),
    archive: (name, version) => request('GET', `${versions(name)}/${version}`),
    publish: (name, files) => request('POST', versions(name), { files }),
    async install(name, version) {
      await request('PUT', `/api/v1/projects/${encodeURIComponent(project)}/workflow-installs/${encodeURIComponent(name)}`, { version });
    },
  };
}

export function contentHash(files: LaneFiles) {
  const hash = createHash('sha256');
  const names = Object.keys(files).map(name => Buffer.from(name)).sort(Buffer.compare);
  for (const name of names) {
    const content = Buffer.from(files[name.toString()]);
    hash.update(`${name.length}:`).update(name).update(`\0${content.length}:`).update(content);
  }
  return 'sha256:' + hash.digest('hex');
}

async function load(dir: string, name: string, shared?: string): Promise<LaneFiles> {
  const md = await readFile(join(dir, 'LANE.md'), 'utf8');
  const files: LaneFiles = { 'LANE.md': md };
  for (const { brief } of parseHeader(md, name).steps) {
    if (!brief) continue;
    const base = shared && brief.startsWith('_shared/') ? shared : dir;
    files[brief] = await readFile(join(base, brief), 'utf8');
  }
  return files;
}

async function save(dir: string, files: LaneFiles) {
  for (const path of Object.keys(files)) relativeFile(path);
  // Publish the header only after all the briefs it names exist. The point between them arms a
  // kill -9 test of an interrupted factory sync (kernel at(), PF_CRASH_AT): the briefs are out,
  // the header and the pin are not.
  for (const path of Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'))) {
    if (path === 'LANE.md') at('lane.briefs-published');
    const file = join(dir, path);
    await writeAsync(file, Buffer.from(files[path]), 0o644);
  }
}

export function workflow({ factory, factoryAt, workspace, version, registry }: WorkflowOptions) {
  const local = join(workspace, '.polyforge', 'workflows');
  async function read(name: string, pin?: LanePin) {
    laneName(name);
    const source = pin?.source ?? (existsSync(join(local, name)) ? 'workspace' : 'factory');
    const revision = pin?.version ?? (source === 'factory' ? version : 0);
    if (pin && pin.name !== name) throw new Error('lane_pin name 不匹配');
    if (source === 'workspace' ? revision !== 0 : !Number.isSafeInteger(revision) || revision < 1) throw new Error('lane_pin version 不匹配');
    let files: LaneFiles;
    switch (source) {
      case 'factory': {
        const root = revision === version ? factory : factoryAt?.(revision);
        if (!root) throw new Error(`lane_pin factory version 不可用：${revision}`);
        files = await load(join(root, name), name, root);
        break;
      }
      case 'workspace': files = await load(join(local, name), name); break;
      case 'registry': files = await connected().archive(name, revision); break;
      default: throw new Error('lane_pin source 不匹配');
    }
    return checked(files, { name, source, version: revision }, pin);
  }
  function checked(files: LaneFiles, meta: Omit<LanePin, 'hash'>, pin?: LanePin) {
    const header = validateHeader(files['LANE.md'], Object.keys(files), meta.name);
    if (pin && pin.hash !== contentHash(files)) throw new Error(`lane_pin hash 不匹配：${meta.name}`);
    return { files, header, pin: { ...meta, hash: pin ? pin.hash : contentHash(files) } };
  }
  async function frozen(dir: string, pin: LanePin) {
    return checked(await load(dir, pin.name), pin, pin);
  }
  async function snapshot(name: string, destination: string, pinned?: LanePin) {
    const { files, header, pin } = await read(name, pinned);
    await save(destination, files);
    return { header, pin };
  }
  function connected() {
    if (!registry) throw new Error('未连接车道注册表');
    return registry;
  }
  async function list(): Promise<LaneEntry[]> {
    const entries = new Map<string, LaneEntry>();
    for (const root of [factory, local]) {
      if (!existsSync(root)) continue;
      for (const { name } of await readdir(root, { withFileTypes: true })) {
        if (name.startsWith('_') || !existsSync(join(root, name, 'LANE.md'))) continue;
        entries.set(name, { name, source: root === local ? 'workspace' : 'factory', version: root === local ? 0 : version });
      }
    }
    const result = [...entries.values()];
    if (registry) for (const row of await registry.list()) result.push({ ...row, source: 'registry' });
    return result;
  }
  async function write(name: string, files: LaneFiles) {
    validateHeader(files['LANE.md'], Object.keys(files), name);
    await save(join(local, laneName(name)), files);
  }
  async function copy(name: string, target: string) {
    const { files, header } = await read(name);
    files['LANE.md'] = formatLane({ ...header, lane: target }, splitLane(files['LANE.md']).body);
    await write(target, files);
  }
  async function reset(name: string) {
    await rm(join(local, laneName(name)), { recursive: true, force: true });
  }
  async function install(name: string, revision: number) {
    const hub = connected();
    const files = await hub.archive(laneName(name), revision);
    await hub.install(name, revision);
    await write(name, files);
  }
  async function publish(name: string) {
    return connected().publish(name, (await read(name)).files);
  }
  const book = '_butler/handbook.md';
  const handbook = {
    read: () => readFile(join(existsSync(join(local, book)) ? local : factory, book), 'utf8'),
    write: (md: string) => save(local, { [book]: md }),
    reset: () => rm(join(local, book), { force: true }),
  };
  return { lanes: { list, read, write, copy, reset, install, publish, snapshot, frozen }, handbook };
}
export * from './lanes.ts';
