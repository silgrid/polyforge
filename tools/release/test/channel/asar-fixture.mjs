#!/usr/bin/env node
// Creates a minimal valid ASAR header (no payload) listing the given paths, for client-package-check tests.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const truncate = args[0] === '--truncate';
if (truncate) args.shift();
const [out, ...entries] = args;
if (!out || !entries.length) {
  console.error('usage: asar-fixture.mjs OUT.asar ENTRY...');
  process.exit(2);
}
const root = { files: {} };
let offset = 0;
const payloads = [];
for (const entry of entries) {
  const parts = entry.split('/').filter(Boolean);
  if (!parts.length) throw new Error('empty entry');
  let node = root;
  for (const [index, name] of parts.entries()) {
    if (index === parts.length - 1) {
      const body = Buffer.from(`${entry}\n`);
      node.files[name] = { size: body.length, offset: String(offset) };
      offset += body.length;
      payloads.push(body);
    }
    else {
      node.files[name] ??= { files: {} };
      if (!node.files[name].files) throw new Error(`not a directory: ${entry}`);
      node = node.files[name];
    }
  }
}
const json = Buffer.from(JSON.stringify(root));
const header = Buffer.alloc(8 + json.length);
header.writeUInt32LE(4 + json.length, 0);
header.writeUInt32LE(json.length, 4);
json.copy(header, 8);
const size = Buffer.alloc(8);
size.writeUInt32LE(4, 0);
size.writeUInt32LE(header.length, 4);
writeFileSync(out, truncate ? Buffer.concat([size, header]) : Buffer.concat([size, header, ...payloads]));
