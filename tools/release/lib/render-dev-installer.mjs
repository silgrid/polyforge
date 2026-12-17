#!/usr/bin/env node
// Renders the install-mac-dev.sh template with the pinned dev Mac envelope fields, public key and segfetch library.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const fail = message => { throw new Error(message); };
try {
  const names = ['template', 'segfetch', 'out', 'public-key', 'version', 'file', 'size', 'sha256', 'dl', 'channel', 'min-macos', 'key-id'];
  const { values } = parseArgs({ options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
  if (names.some(name => !values[name])) fail('missing argument');
  const template = readFileSync(values.template, 'utf8');
  const segfetch = readFileSync(values.segfetch, 'utf8');
  const lib = /^# BEGIN segfetch-lib\n([\s\S]*?)^# END segfetch-lib$/m.exec(segfetch)?.[1];
  if (lib === undefined) fail('segfetch.sh: library markers missing');
  const pub = readFileSync(values['public-key'], 'utf8');
  const pins = {
    VERSION: values.version, FILE: values.file, SIZE: values.size, SHA256: values.sha256, DL: values.dl,
    CHANNEL: values.channel, MIN_MACOS: values['min-macos'], KEY_ID: values['key-id'],
  };
  let out = template.replace(/^# @@SEGFETCH-LIB@@$/m, () => `# --- segfetch library, inlined from site/segfetch.sh ---\n${lib}# --- end of segfetch library ---`);
  out = out.replace(/@@PUBLIC_KEY_PEM@@\n/, () => pub.endsWith('\n') ? pub : pub + '\n');
  out = out.replace(/@@([A-Z0-9_]+)@@/g, (_, name) => pins[name] ?? fail(`install-mac-dev.sh: unknown pin ${name}`));
  if (out.includes('@@')) fail('install-mac-dev.sh: unreplaced marker');
  writeFileSync(values.out, out, { mode: 0o644 });
} catch (error) { console.error(`render-dev-installer: ${error.message}`); process.exitCode = 1; }
