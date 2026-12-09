const decimal = '(0|[1-9][0-9]*)';
const spelling = new RegExp(`^${decimal}\\.${decimal}\\.${decimal}(?:-(dev|gmi|rc)\\.${decimal}(\\.1)?)?(?:\\.dev\\.([1-9][0-9]*))?$`);
const bridgeVersion = '0.3.0-rc.3.1';
const maxPayloadLength = 128;
const precedence = { dev: 0, gmi: 1, rc: 2 };

function parse(value) {
  if (typeof value !== 'string' || value.length > maxPayloadLength) return;
  const match = spelling.exec(value);
  if (!match || match[0] !== value) return;
  const [, major, minor, patch, line, serial, bridge, development] = match;
  if (bridge && value !== bridgeVersion) return;
  if (development && line && line !== 'rc') return;
  return { major, minor, patch, line, serial, bridge, development };
}

export function parseReleasePayloadVersion(value) {
  const parsed = parse(value);
  if (!parsed) return;
  const { line, bridge, development } = parsed;
  const kind = development ? 'development' : bridge ? 'bridge' : line === 'dev' ? 'legacy-dev' : line ?? 'stable';
  const anchor = development ? value.slice(0, -('.dev.'.length + development.length)) : value;
  return { version: value, kind, anchor, development: development ?? null };
}

export function parseReleaseTag(value) {
  if (typeof value !== 'string' || !value.startsWith('v') || value.length > maxPayloadLength + 1) return;
  return parseReleasePayloadVersion(value.slice(1));
}

// Decimal identifiers are exact even when they do not fit in a machine number.
function compareDecimal(a, b) {
  return Math.sign(a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
}

function lineRank(line) {
  return line === undefined ? 3 : precedence[line];
}

export function compareReleaseVersions(left, right) {
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) throw new TypeError('Expected two exact Polyforge release payload versions');

  const anchors = compareDecimal(a.major, b.major) || compareDecimal(a.minor, b.minor) || compareDecimal(a.patch, b.patch)
    || Math.sign(lineRank(a.line) - lineRank(b.line)) || compareDecimal(a.serial ?? '0', b.serial ?? '0')
    || (a.bridge ? 1 : 0) - (b.bridge ? 1 : 0);
  if (anchors) return anchors;
  if (a.development && b.development) return compareDecimal(a.development, b.development);
  return a.development ? -1 : b.development ? 1 : 0;
}
