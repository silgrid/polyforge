import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { laneName, parseHeader, relativeFile, validateHeader, type LaneFiles, type LanePin } from '../model/index.ts';

export type WorkflowOptions = {
  factory: string;
  workspace: string;
  version: number;
  registry?: { archive(name: string, version: number): Promise<LaneFiles> };
};

export function contentHash(files: LaneFiles) {
  const hash = createHash('sha256');
  const names = Object.keys(files).map(name => Buffer.from(name)).sort(Buffer.compare);
  for (const name of names) {
    const content = Buffer.from(files[name.toString()]);
    hash.update(`${name.length}:`).update(name).update(`\0${content.length}:`).update(content);
  }
  return 'sha256:' + hash.digest('hex');
}

async function load(root: string, name: string, factory: boolean): Promise<LaneFiles> {
  const dir = join(root, name);
  const md = await readFile(join(dir, 'LANE.md'), 'utf8');
  const files: LaneFiles = { 'LANE.md': md };
  for (const { brief } of parseHeader(md, name).steps) {
    if (!brief) continue;
    const base = factory && brief.startsWith('_shared/') ? root : dir;
    files[brief] = await readFile(join(base, brief), 'utf8');
  }
  return files;
}

async function save(dir: string, files: LaneFiles) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, relativeFile(path));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

export function workflow({ factory, workspace, version, registry }: WorkflowOptions) {
  const local = join(workspace, '.polyforge', 'workflows');
  async function read(name: string, pin?: LanePin) {
    laneName(name);
    const source = pin?.source ?? (existsSync(join(local, name)) ? 'workspace' : 'factory');
    const revision = source === 'factory' ? version : source === 'registry' ? pin!.version : 0;
    if (pin && (pin.name !== name || pin.version !== revision)) throw new Error('lane_pin name/version 不匹配');
    let files: LaneFiles;
    if (source === 'registry') {
      if (!registry) throw new Error('未连接车道注册表');
      files = await registry.archive(name, revision);
    } else {
      files = await load(source === 'workspace' ? local : factory, name, source === 'factory');
    }
    const header = validateHeader(files['LANE.md'], Object.keys(files), name);
    const hash = contentHash(files);
    if (pin && pin.hash !== hash) throw new Error(`lane_pin hash 不匹配：${name}`);
    return { files, header, pin: { name, source, version: revision, hash } };
  }
  async function snapshot(name: string, destination: string, pinned?: LanePin) {
    const { files, header, pin } = await read(name, pinned);
    await save(destination, files);
    return { header, pin };
  }
  return { lanes: { read, snapshot } };
}
