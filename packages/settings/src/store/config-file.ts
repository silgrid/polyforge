import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import { withConfigWriter } from '../config/edit.ts';
import {
  checkConfig, type ConfigDocument, type Section, type SectionPatch, type SectionValue, type Snapshot, type Version,
} from '../model/config-file.ts';
import { parse, render, type DiskConfig } from './config-toml.ts';

export class ConfigConflict extends Error {
  constructor() {
    super('配置已更改，请刷新后重试。');
  }
}

function load(path: string) {
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const doc = parse(text);
  checkConfig(doc.config);
  return doc;
}

function hash(source: string) {
  return createHash('sha256').update(source).digest('hex');
}

function visible(config: DiskConfig): ConfigDocument {
  for (const entry of Object.values(config.hub)) delete entry.api_key;
  return config;
}

function entry(config: ConfigDocument, id: Section) {
  if (id === 'host') return config.host;
  if ('hub' in id) return Object.hasOwn(config.hub, id.hub) ? config.hub[id.hub] : undefined;
  return config.workspace[id.workspace];
}

function snapshot<S extends Section>(doc: ReturnType<typeof parse>, id: S): Snapshot<SectionValue<S>> {
  const value = entry(visible(doc.config), id);
  return { value: value as SectionValue<S>, cas: hash(doc.section(id).raw) };
}

export function configFile(path = join(homedir(), '.config/polyforge/config.toml')) {
  function read(): ConfigDocument;
  function read<S extends Section>(section: S): Snapshot<SectionValue<S>>;
  function read(section?: Section) {
    const doc = load(path);
    return section ? snapshot(doc, section) : visible(doc.config);
  }

  function update<S extends Section>(section: S, patch: SectionPatch<S>, { cas }: Version) {
    return withConfigWriter(path, () => {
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
      write(path, Buffer.from(source), 0o600);
      return snapshot(saved, section);
    });
  }
  return { read, update };
}

export type ConfigFile = ReturnType<typeof configFile>;
