import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../packages/contract/src/release-order.mjs';

const [verb, a, b] = process.argv.slice(2);
if (verb === 'core' && a !== undefined && b === undefined) {
  const parsed = parseReleasePayloadVersion(a);
  if (!parsed) process.exit(1);
  console.log(parsed.anchor.split('-')[0]);
} else if (verb === 'kind' && a !== undefined && b === undefined) {
  const parsed = parseReleasePayloadVersion(a);
  if (!parsed) process.exit(1);
  console.log(parsed.kind);
} else if (verb === 'cmp' && a !== undefined && b !== undefined) {
  if (!parseReleasePayloadVersion(a) || !parseReleasePayloadVersion(b)) process.exit(2);
  console.log(compareReleaseVersions(a, b));
} else {
  console.error('usage: release-version.mjs core V | kind V | cmp A B');
  process.exit(2);
}
