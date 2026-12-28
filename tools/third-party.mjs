import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const yamlDir = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));

// yaml's ES module build: its CommonJS build, the one Node picks, needs a require() an ESM bundle cannot serve.
export const alias = { yaml: join(yamlDir, 'browser', 'index.js') };

// The builds drop every source comment (legalComments: 'none'), so the ISC notice each copy must carry is added here.
export function notice() {
  const { name, version, license } = JSON.parse(readFileSync(join(yamlDir, 'package.json'), 'utf8'));
  const text = readFileSync(join(yamlDir, 'LICENSE'), 'utf8').trimEnd().replaceAll('*/', '* /');
  return `/*! Third-party code in this file: ${name}@${version} (${license})\n\n${text}\n*/`;
}
