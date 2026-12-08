#!/usr/bin/env node
// The butler's 「待你确认」 list: the questions it holds for the user, kept in <dir>/pending.json so the host can
// show their count and the page can answer them. The list stays on this host; the handover copies it.
//
//   node pending.mjs add  --dir D --title T [--body B] [--slug S] [--step X] --option id=label[*] …   prints the new id
//   node pending.mjs done --dir D <id>
//   node pending.mjs list --dir D [--json]
//
// A trailing * marks the option the butler advises. This file is a factory copy: it may be edited, and restored.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function fail(message) {
  process.stderr.write(`pending.mjs: ${message}\n`);
  process.exit(2);
}

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = { option: [] };
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) { args.push(arg); continue; }
    const name = arg.slice(2);
    if (name === 'json') { flags.json = true; continue; }
    const value = rest[++i];
    if (value === undefined) fail(`--${name} needs a value`);
    if (name === 'option') flags.option.push(value);
    else flags[name] = value;
  }
  return { command, flags, args };
}

function load(file) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (doc && Array.isArray(doc.items)) return { next: Number.isSafeInteger(doc.next) ? doc.next : doc.items.length + 1, items: doc.items };
  } catch (error) {
    if (error.code !== 'ENOENT') fail(`cannot read ${file}: ${error.message}`);
  }
  return { next: 1, items: [] };
}

function save(dir, file, doc) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.pending.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify({ version: 1, ...doc }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

const { command, flags, args } = parse(process.argv.slice(2));
if (!flags.dir) fail('--dir is required');
const file = join(flags.dir, 'pending.json');
const doc = load(file);

if (command === 'add') {
  if (!flags.title?.trim()) fail('--title is required');
  const options = flags.option.map(text => {
    const at = text.indexOf('=');
    if (at <= 0) fail(`--option ${text}: want id=label`);
    let id = text.slice(0, at).trim();
    const recommended = id.endsWith('*');
    if (recommended) id = id.slice(0, -1).trim();
    const label = text.slice(at + 1).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || !label) fail(`--option ${text}: want id=label`);
    return { id, label, ...(recommended ? { recommended: true } : {}) };
  });
  const id = `q${doc.next}`;
  const item = { id, at: new Date().toISOString(), title: flags.title.trim(), options,
    ...(flags.body ? { body: flags.body } : {}), ...(flags.slug ? { slug: flags.slug } : {}), ...(flags.step ? { step: flags.step } : {}) };
  save(flags.dir, file, { next: doc.next + 1, items: [...doc.items, item] });
  process.stdout.write(`${id}\n`);
} else if (command === 'done') {
  const [id] = args;
  if (!id) fail('done: name the id');
  const items = doc.items.filter(item => item?.id !== id);
  if (items.length !== doc.items.length) save(flags.dir, file, { next: doc.next, items });
  process.stdout.write(items.length !== doc.items.length ? `${id} done\n` : `${id} is not on the list\n`);
} else if (command === 'list') {
  if (flags.json) process.stdout.write(`${JSON.stringify(doc.items)}\n`);
  else if (!doc.items.length) process.stdout.write('无\n');
  else for (const item of doc.items) process.stdout.write(`${item.id}  ${item.title}\n`);
} else {
  fail('want add, done or list');
}
