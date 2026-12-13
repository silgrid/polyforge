import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { at, withWriteLock, writeHooked } from '@polyforge/kernel';
import { defaultConfigPath } from '../config/host.ts';
import {
  checkConfig, type ConfigDocument, type RuntimeConfig, type Section, type SectionPatch, type SectionValue, type Snapshot, type Version,
} from '../model/config-file.ts';
import { parse, render, workspaceKey } from './config-toml.ts';

// The cross-process lock is non-reentrant; serialize local writers by file first.
const writers = new Map<string, Promise<void>>();

function withConfigWriter<T>(path: string, writeSection: () => T): Promise<T> {
  const previous = writers.get(path) ?? Promise.resolve();
  const run = previous.then(() => withWriteLock(path, writeSection));
  const tail = run.then(() => {}, () => {});
  writers.set(path, tail);
  void tail.then(() => {
    if (writers.get(path) === tail) writers.delete(path);
  });
  return run;
}

export class ConfigConflict extends Error {
  constructor() {
    super('配置已更改，请刷新后重试。');
  }
}

// Routing and admission must still check all bindings, but a broken policy in
// one workspace cannot prevent another workspace from taking a ticket.
function selectPolicies(config: RuntimeConfig, scope: Section) {
  for (const [path, ws] of Object.entries(config.workspace)) {
    if (typeof scope === 'object' && 'workspace' in scope && path === scope.workspace) continue;
    for (const [name, project] of Object.entries(ws.project ?? {})) {
      ws.project![name] = { hub: project.hub };
    }
  }
}

function load(path: string, scope?: Section) {
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  let doc: ReturnType<typeof parse> | undefined;
  try {
    doc = parse(text);
    if (scope) selectPolicies(doc.config, scope);
    checkConfig(doc.config);
    return doc;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const line = 'key' in error && typeof error.key === 'string' && doc?.lineOf(error.key);
    throw new Error(`${error.message}${line ? ` at line ${line}` : ''} in ${path}`);
  }
}

function hash(source: string) {
  return createHash('sha256').update(source).digest('hex');
}

function visible(config: RuntimeConfig): ConfigDocument {
  for (const entry of Object.values(config.hub)) delete entry.api_key;
  return config;
}

function entry(config: ConfigDocument, id: Section) {
  if (id === 'host') return config.host;
  if ('hub' in id) return Object.hasOwn(config.hub, id.hub) ? config.hub[id.hub] : undefined;
  return config.workspace[id.workspace];
}

function sectionId<S extends Section>(id: S): S {
  return typeof id === 'object' && 'workspace' in id ? { ...id, workspace: workspaceKey(id.workspace) } : id;
}

function snapshot<S extends Section>(doc: ReturnType<typeof parse>, id: S): Snapshot<SectionValue<S>> {
  const value = entry(visible(doc.config), id);
  return { value: value as SectionValue<S>, cas: hash(doc.section(id).raw) };
}

export function configFile(filename?: string) {
  const path = resolve(filename || defaultConfigPath());

  // Only connection assembly may consume this snapshot, never a page or socket response.
  function runtime(): RuntimeConfig {
    return load(path).config;
  }

  function routing(): ConfigDocument {
    return visible(load(path, 'host').config);
  }

  function read(): ConfigDocument;
  function read<S extends Section>(section: S): Snapshot<SectionValue<S>>;
  function read(section?: Section) {
    if (!section) return visible(load(path).config);
    const id = sectionId(section);
    return snapshot(load(path, id), id);
  }

  function update<S extends Section>(requested: S, patch: SectionPatch<S>, { cas }: Version) {
    return withConfigWriter(path, () => {
      const section = sectionId(requested);
      const doc = load(path);
      const target = doc.section(section);
      if (hash(target.raw) !== cas) throw new ConfigConflict();
      const value: Record<string, unknown> = { ...entry(doc.config, section) };
      if (patch !== null) {
        for (const [key, v] of Object.entries(patch)) {
          if (v === null) delete value[key];
          else value[key] = v;
        }
      }
      const next = patch === null ? undefined : value;
      const id: Section = section;
      if (typeof id === 'string') doc.config.host = value;
      else {
        const [entries, name]: [Record<string, object>, string] = 'hub' in id
          ? [doc.config.hub, id.hub] : [doc.config.workspace, id.workspace];
        if (next) Object.defineProperty(entries, name, { enumerable: true, value: next });
        else delete entries[name];
      }
      let source = target.replace(render(section, next));
      // Removing a connection and its project mappings is one atomic change.
      if (!next && typeof id !== 'string' && 'hub' in id) {
        for (const [workspace, ws] of Object.entries(doc.config.workspace)) {
          const projects = Object.entries(ws.project ?? {});
          if (!projects.some(([, p]) => p.hub === id.hub)) continue;
          ws.project = Object.fromEntries(projects.filter(([, p]) => p.hub !== id.hub));
          source = parse(source).section({ workspace }).replace(render({ workspace }, ws));
        }
      }
      checkConfig(doc.config);
      const saved = parse(source);
      writeHooked(path, Buffer.from(source), 0o600, () => at('config.before-rename'), () => at('config.after-rename'));
      return snapshot(saved, section);
    });
  }
  return { read, routing, runtime, update };
}

export type ConfigFile = ReturnType<typeof configFile>;
