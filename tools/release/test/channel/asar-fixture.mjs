#!/usr/bin/env node
// Creates a minimal valid ASAR header (no payload) listing the given paths, for client-package-check tests.
import { writeFileSync } from 'node:fs';

const [out, ...entries] = process.argv.slice(2);
if (!out || !entries.length) {
  console.error('usage: asar-fixture.mjs OUT.asar ENTRY...');
  process.exit(2);
}
const root = { files: {} };
for (const entry of entries) {
  const parts = entry.split('/').filter(Boolean);
  if (!parts.length) throw new Error('empty entry');
  let node = root;
  for (const [index, name] of parts.entries()) {
    if (index === parts.length - 1) node.files[name] = { size: 1 };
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
writeFileSync(out, Buffer.concat([size, header]));
