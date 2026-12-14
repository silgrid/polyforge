// third-party.mjs — the npm packages the pf and station bundles carry (yaml, the only one) and what the builds that
// bundle them (apps/pf/scripts/build.mjs, apps/station/bundle/build-station.mjs, apps/hostop/build.mjs) do for them:
//
//   - alias: npm yaml's ES module build. Its CommonJS build, the one Node picks, requires node builtins, and an ESM
//     bundle cannot serve a require(); the ES module build is the same code.
//   - notice(): the license notice each copy must carry (ISC: the copyright and permission notice in all copies), the
//     bundle's leading /*! … */ comment, taken from the package's own package.json and LICENSE. The builds drop every
//     source comment (legalComments: 'none'), so this banner is where the notice lives.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const yamlDir = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));

/** esbuild's alias for the bundled packages. */
export const alias = { yaml: join(yamlDir, 'browser', 'index.js') };

/** The leading comment naming each bundled package, its version and license, with its LICENSE text. */
export function notice() {
  const { name, version, license } = JSON.parse(readFileSync(join(yamlDir, 'package.json'), 'utf8'));
  const text = readFileSync(join(yamlDir, 'LICENSE'), 'utf8').trimEnd().replaceAll('*/', '* /');
  return `/*! Third-party code in this file: ${name}@${version} (${license})\n\n${text}\n*/`;
}
