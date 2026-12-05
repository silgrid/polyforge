// Every platform's app icon, generated from the two masters beside this file (owner 2026-12-04):
//   icon-master.svg – the icon: a blue rounded square, a long white stem, a ring against it (read as 「P」) carrying three
//                     white dots, the top one with a blue centre;
//   icon-small.svg  – the same stem and ring without the dots, for any bitmap of 32 px or less.
// The drawing is never changed. Where a platform masks the icon or keeps a safe area, a variant only drops the rounded
// corners the platform draws itself, or scales the whole master uniformly about its centre and adds a margin; the
// parameters are the constants below. Rasterised with the Chromium @playwright/test already installs; PNGs are encoded
// here (node:zlib), the icns is assembled here: no other tool.
//
// Usage, from the repository root:  env -u NODE_ENV node apps/brand/generate.mjs
// Rewrites every output listed in OUTPUTS (and the launcher's inline mark); commit the result.
import { chromium } from '@playwright/test';
import { crc32, deflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const apps = join(here, '..');
const SMALL_MAX = 32;            // bitmaps this size or smaller use icon-small.svg
const MAC_BODY = 824 / 1024;     // macOS icon grid: the rounded square 824 px of 1024, centred (a 100 px margin)
const MASKABLE_SCALE = 0.9;      // PWA maskable: the drawing scaled to keep inside the 40 % safe circle
const MASKABLE_SAFE = 0.4;
const ANDROID_VIEWPORT = 72;     // adaptive icon: the master's square is the 72 dp viewport of the 108 dp layer
const ANDROID_LAYER = 108;
const ANDROID_SAFE = 33;         // its safe zone: a circle of 66 dp diameter

// ---- the masters --------------------------------------------------------------------------------------------------

/** A master: its text, viewBox size, background rect and the glyph elements drawn over it. */
function readMaster(name) {
  const text = readFileSync(join(here, name), 'utf8').trim();
  const open = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+(?:\.\d+)?) \1">/.exec(text);
  if (!open || !text.endsWith('</svg>')) throw new Error(`${name}: expected <svg viewBox="0 0 N N">…</svg>`);
  const body = text.slice(open[0].length, -'</svg>'.length);
  const elements = [...body.matchAll(/<(rect|path|circle)((?: [\w-]+="[^"]*")*)\/>/g)].map(([source, tag, attrs]) => ({
    source, tag, attrs: Object.fromEntries([...attrs.matchAll(/ ([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])),
  }));
  if (elements.map(element => element.source).join('') !== body) throw new Error(`${name}: only <rect>, <path> and <circle> are supported`);
  const size = Number(open[1]);
  const [background, ...glyph] = elements;
  const { tag, attrs } = background;
  if (tag !== 'rect' || attrs.width !== open[1] || attrs.height !== open[1] || attrs.x || attrs.y) {
    throw new Error(`${name}: the first element must be the full-size background <rect>`);
  }
  return { name, text, size, background, glyph, colour: attrs.fill };
}

const master = readMaster('icon-master.svg');
const small = readMaster('icon-small.svg');
if (master.size !== small.size || master.colour !== small.colour) throw new Error('the two masters must share their size and colour');

const svg = (size, content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${content}</svg>`;
const glyphOf = m => m.glyph.map(element => element.source).join('');
/** Full bleed: the square without its rounded corners, for a platform that applies its own mask (iOS, maskable). */
const square = m => svg(m.size, `<rect width="${m.size}" height="${m.size}" fill="${m.colour}"/>${glyphOf(m)}`);
/** Full bleed with the drawing scaled by SCALE about the centre (PWA maskable). */
const scaled = (m, scale) => {
  const c = m.size / 2;
  return svg(m.size, `<rect width="${m.size}" height="${m.size}" fill="${m.colour}"/><g transform="translate(${c} ${c}) scale(${scale}) translate(${-c} ${-c})">${glyphOf(m)}</g>`);
};
/** The whole master, rounded corners kept, inside a transparent margin (macOS icon grid). */
const inset = (m, body) => {
  const canvas = 1024;
  const side = canvas * body;
  const at = (canvas - side) / 2;
  return svg(canvas, `<svg x="${at}" y="${at}" width="${side}" height="${side}" viewBox="0 0 ${m.size} ${m.size}">${m.text.replace(/^<svg[^>]*>|<\/svg>$/g, '')}</svg>`);
};

/** The farthest point the glyph reaches from the square's centre, in master units. */
function reach(m) {
  const c = m.size / 2;
  const distance = (x, y) => Math.hypot(x - c, y - c);
  let far = 0;
  for (const { tag, attrs } of m.glyph) {
    const stroke = attrs.stroke && attrs.stroke !== 'none' ? Number(attrs['stroke-width'] ?? 1) / 2 : 0;
    if (tag === 'circle') far = Math.max(far, distance(Number(attrs.cx), Number(attrs.cy)) + Number(attrs.r) + stroke);
    else if (tag === 'path') {
      for (const [x, y] of pathPoints(attrs.d)) far = Math.max(far, distance(x, y) + stroke);
    } else throw new Error(`${m.name}: no <${tag}> in a glyph`);
  }
  return far;
}

/** The vertices of an absolute M/L/H/V path (all a master uses). */
function pathPoints(d) {
  const points = [];
  let x = 0;
  let y = 0;
  for (const [, command, args] of d.matchAll(/([MLHV])([^MLHV]*)/g)) {
    const n = args.trim().split(/[\s,]+/).map(Number);
    if (command === 'H') x = n[0];
    else if (command === 'V') y = n[0];
    else [x, y] = n;
    points.push([x, y]);
  }
  if (!points.length || /[^MLHV\d\s,.-]/.test(d)) throw new Error(`unsupported path ${d}`);
  return points;
}

// The safe areas hold, as drawn (checked here, not assumed).
const masterReach = reach(master) / master.size;
if (masterReach * MASKABLE_SCALE > MASKABLE_SAFE) throw new Error(`maskable: the drawing reaches ${masterReach * MASKABLE_SCALE} > ${MASKABLE_SAFE}`);
if (masterReach * ANDROID_VIEWPORT > ANDROID_SAFE) throw new Error(`adaptive icon: the drawing reaches ${masterReach * ANDROID_VIEWPORT} dp > ${ANDROID_SAFE}`);

// ---- Android vector drawables -------------------------------------------------------------------------------------

const argb = colour => {
  const hex = { '#fff': 'FFFFFF' }[colour] ?? /^#([0-9a-f]{6})$/i.exec(colour)?.[1];
  if (!hex) throw new Error(`colour ${colour}`);
  return `#FF${hex.toUpperCase()}`;
};
const circlePath = ({ cx, cy, r }) => `M${Number(cx) - Number(r)},${cy}a${r},${r} 0 1,1 ${2 * r},0a${r},${r} 0 1,1 ${-2 * r},0`;

/**
 * One <path> per glyph element. MONOCHROME (a themed icon is one colour): an element of the background colour is a hole
 * instead, cut out of every shape under it — the top dot's centre out of the dot and of the ring through it; a stroked
 * ring then becomes the filled band it draws. A shape it only partly covers is not supported (the masters have none).
 */
function vectorPaths(m, monochrome) {
  const shapes = [];
  for (const { tag, attrs } of m.glyph) {
    const filled = attrs.fill && attrs.fill !== 'none';
    const circle = tag === 'circle' ? { cx: Number(attrs.cx), cy: Number(attrs.cy), r: Number(attrs.r) } : undefined;
    if (monochrome && filled && attrs.fill === m.colour) {
      if (!circle) throw new Error(`${m.name}: a background-coloured <${tag}>`);
      for (const shape of shapes) {
        const covered = coverage(shape, circle);
        if (covered === 'partly') throw new Error(`${m.name}: a background-coloured dot partly over a shape`);
        if (covered === 'inside') shape.holes.push(circle);
      }
      continue;
    }
    shapes.push({ tag, attrs, circle, filled, holes: [] });
  }
  return shapes.map(({ tag, attrs, circle, filled, holes }) => {
    const colour = monochrome ? '#FFFFFFFF' : argb(filled ? attrs.fill : attrs.stroke);
    const cut = holes.map(circlePath).join('');
    let paint;
    let data;
    if (filled) {
      data = (circle ? circlePath(circle) : attrs.d) + cut;
      paint = `android:fillColor="${colour}"`;
    } else if (holes.length) {
      // The band a stroked ring draws, as two circles filled even-odd.
      const half = Number(attrs['stroke-width']) / 2;
      data = circlePath({ ...circle, r: circle.r + half }) + circlePath({ ...circle, r: circle.r - half }) + cut;
      paint = `android:fillColor="${colour}"`;
    } else {
      data = circle ? circlePath(circle) : attrs.d;
      paint = `android:strokeColor="${colour}" android:strokeWidth="${attrs['stroke-width']}"${attrs['stroke-linecap'] ? ` android:strokeLineCap="${attrs['stroke-linecap']}"` : ''}`;
    }
    const evenOdd = holes.length ? ' android:fillType="evenOdd"' : '';
    return `        <path android:pathData="${data}" ${paint}${evenOdd} />`;
  }).join('\n');
}

/** Whether the disc HOLE lies 'inside' SHAPE's paint, 'outside' it, or 'partly' over its edge. */
function coverage({ tag, attrs, circle, filled }, hole) {
  const sorted = (near, far, inner, outer) => (near >= inner && far <= outer ? 'inside' : far <= inner || near >= outer ? 'outside' : 'partly');
  if (circle) {
    const d = Math.hypot(circle.cx - hole.cx, circle.cy - hole.cy);
    const half = filled ? 0 : Number(attrs['stroke-width']) / 2;
    const inner = filled ? -Infinity : circle.r - half;
    return sorted(d - hole.r, d + hole.r, inner, circle.r + half);
  }
  if (tag !== 'path' || filled) throw new Error(`no <${tag}> in a glyph`);
  // A stroked polyline: a hole clear of every segment by the half stroke is outside it.
  const half = Number(attrs['stroke-width']) / 2;
  const points = pathPoints(attrs.d);
  const clear = points.slice(1).every(([x2, y2], i) => {
    const [x1, y1] = points[i];
    const length = Math.hypot(x2 - x1, y2 - y1) || 1;
    const t = Math.max(0, Math.min(1, ((hole.cx - x1) * (x2 - x1) + (hole.cy - y1) * (y2 - y1)) / length ** 2));
    return Math.hypot(hole.cx - (x1 + t * (x2 - x1)), hole.cy - (y1 + t * (y2 - y1))) >= half + hole.r;
  });
  return clear ? 'outside' : 'partly';
}

function vectorDrawable(m, monochrome) {
  // The master's square fills the 72 dp viewport: viewport units are master units, the layer 108 / 72 of the square.
  const viewport = m.size * ANDROID_LAYER / ANDROID_VIEWPORT;
  const offset = (viewport - m.size) / 2;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by apps/brand/generate.mjs from apps/brand/${m.name}: do not edit. The adaptive icon's ${monochrome
    ? 'monochrome layer (Android 13 themed icons): one colour, the top dot\'s blue centre cut out'
    : 'foreground: the master without its rounded square, which the launcher\'s mask over @color/ic_launcher_background draws'};
     the master's square is the 72 dp viewport of the 108 dp layer. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="${ANDROID_LAYER}dp" android:height="${ANDROID_LAYER}dp" android:viewportWidth="${viewport}" android:viewportHeight="${viewport}">
    <group android:translateX="${offset}" android:translateY="${offset}">
${vectorPaths(m, monochrome)}
    </group>
</vector>
`;
}

const adaptiveIcon = `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by apps/brand/generate.mjs: do not edit. The launcher icon (minSdk 26: every device takes this). -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`;
const adaptiveColour = `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by apps/brand/generate.mjs from apps/brand/icon-master.svg: do not edit. The adaptive icon's background. -->
<resources>
    <color name="ic_launcher_background">${master.colour.toUpperCase()}</color>
</resources>
`;

// ---- outputs ------------------------------------------------------------------------------------------------------

const pick = size => (size <= SMALL_MAX ? small : master);
const appIconSet = `{
  "images" : [
    {
      "filename" : "%FILE%",
      "idiom" : "universal",
      "platform" : "ios",
      "size" : "1024x1024"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
`;
const catalog = `{
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
`;

/** [path under apps/, kind, …]: png (svg, size, opaque), icns (entries), text. */
const OUTPUTS = [
  // Mac app (electron-builder mac.icon): the macOS grid.
  ['client/assets/icon.icns', 'icns', [
    ['icp4', 16], ['icp5', 32], ['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
  ]],
  // Linux desktop (electron-builder linux.icon, a set by size): the master as drawn.
  ...[16, 24, 32, 48, 64, 128, 256, 512].map(size => [`client/assets/linux/${size}x${size}.png`, 'png', pick(size).text, size, false]),
  // Host page as an installed web app (pwa-manifest.mjs).
  ['client/src/renderer/pwa/icon-192.png', 'png', master.text, 192, false],
  ['client/src/renderer/pwa/icon-512.png', 'png', master.text, 512, false],
  ['client/src/renderer/pwa/icon-maskable-512.png', 'png', scaled(master, MASKABLE_SCALE), 512, true],
  ...[152, 167, 180].map(size => [`client/src/renderer/pwa/apple-touch-icon-${size}.png`, 'png', square(master), size, true]),
  ['client/src/renderer/pwa/favicon.svg', 'text', `${small.text}\n`],
  ['client/src/renderer/pwa/favicon-32.png', 'png', small.text, 32, false],
  // Android adaptive icon (manifest android:icon="@mipmap/ic_launcher").
  ['android/app/src/main/res/mipmap-anydpi/ic_launcher.xml', 'text', adaptiveIcon],
  ['android/app/src/main/res/values/ic_launcher.xml', 'text', adaptiveColour],
  ['android/app/src/main/res/drawable/ic_launcher_foreground.xml', 'text', vectorDrawable(master, false)],
  ['android/app/src/main/res/drawable/ic_launcher_monochrome.xml', 'text', vectorDrawable(master, true)],
  // iPhone app (XcodeGen's iOS application preset names the AppIcon set) and the Capacitor lab: opaque, full bleed.
  ['ios/App/Resources/Assets.xcassets/Contents.json', 'text', catalog],
  ['ios/App/Resources/Assets.xcassets/AppIcon.appiconset/Contents.json', 'text', appIconSet.replace('%FILE%', 'AppIcon-1024.png')],
  ['ios/App/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png', 'png', square(master), 1024, true],
  ['mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', 'png', square(master), 1024, true],
  // Home page: tab icon and the header and footer marks (26 and 22 px).
  ['site/src/favicon.svg', 'text', `${small.text}\n`],
];
// The Mac launcher's mark (34 px, inline: the launcher's CSP loads no image), between its two marker comments.
const LAUNCHER = 'client/src/launcher/index.html';

// ---- rasterising and encoding -------------------------------------------------------------------------------------

/** RGBA pixels of SVG drawn at SIZE × SIZE by Chromium. */
async function rasterise(page, text, size) {
  const sized = text.replace('<svg ', `<svg width="${size}" height="${size}" `);
  const base64 = await page.evaluate(async ({ sized, size }) => {
    const image = new Image();
    image.src = `data:image/svg+xml;base64,${btoa(sized)}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, size, size);
    const pixels = context.getImageData(0, 0, size, size).data;
    let binary = '';
    for (let i = 0; i < pixels.length; i += 0x8000) binary += String.fromCharCode(...pixels.subarray(i, i + 0x8000));
    return btoa(binary);
  }, { sized, size });
  return Buffer.from(base64, 'base64');
}

/** A PNG of RGBA pixels: RGBA, or RGB when OPAQUE (every pixel must then be opaque). */
function encodePng(size, rgba, opaque) {
  const channels = opaque ? 3 : 4;
  const stride = size * channels;
  const pixels = Buffer.alloc(stride * size);
  for (let i = 0, o = 0; i < rgba.length; i += 4) {
    if (opaque && rgba[i + 3] !== 255) throw new Error('an opaque icon has a transparent pixel');
    pixels[o++] = rgba[i]; pixels[o++] = rgba[i + 1]; pixels[o++] = rgba[i + 2];
    if (!opaque) pixels[o++] = rgba[i + 3];
  }
  // Per row, the filter with the smallest sum of absolute values (the usual heuristic).
  const raw = Buffer.alloc((stride + 1) * size);
  const row = Buffer.alloc(stride);
  for (let y = 0; y < size; y++) {
    const line = pixels.subarray(y * stride, (y + 1) * stride);
    const above = y ? pixels.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    let best;
    for (let filter = 0; filter < 5; filter++) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? line[x - channels] : 0;
        const b = above[x];
        const c = x >= channels ? above[x - channels] : 0;
        const p = a + b - c;
        const predictor = [0, a, b, (a + b) >> 1,
          Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c][filter];
        row[x] = (line[x] - predictor) & 0xff;
        sum += row[x] < 128 ? row[x] : 256 - row[x];
      }
      if (!best || sum < best.sum) best = { sum, filter, bytes: Buffer.from(row) };
    }
    raw[y * (stride + 1)] = best.filter;
    best.bytes.copy(raw, y * (stride + 1) + 1);
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, opaque ? 2 : 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** An icns of PNG entries ([type, png]). */
function encodeIcns(entries) {
  const parts = entries.map(([type, png]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(8 + parts.reduce((total, part) => total + part.length, 0), 4);
  return Buffer.concat([head, ...parts]);
}

// ---- run ----------------------------------------------------------------------------------------------------------

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const cache = new Map();
  const png = async (text, size, opaque) => {
    const key = `${size}:${opaque}:${text}`;
    if (!cache.has(key)) cache.set(key, encodePng(size, await rasterise(page, text, size), opaque));
    return cache.get(key);
  };
  rmSync(join(apps, 'client/assets/linux'), { recursive: true, force: true });
  for (const [path, kind, ...args] of OUTPUTS) {
    let bytes;
    if (kind === 'png') bytes = await png(...args);
    else if (kind === 'icns') {
      bytes = encodeIcns(await Promise.all(args[0].map(async ([type, size]) => [type, await png(inset(pick(size), MAC_BODY), size, false)])));
    } else bytes = args[0];
    mkdirSync(dirname(join(apps, path)), { recursive: true });
    writeFileSync(join(apps, path), bytes);
    console.log(`${relative(process.cwd(), join(apps, path))}`);
  }
} finally {
  await browser.close();
}

const launcher = readFileSync(join(apps, LAUNCHER), 'utf8');
const marked = /(<!-- brand: generated by apps\/brand\/generate\.mjs from icon-master\.svg -->)[\s\S]*?(<!-- \/brand -->)/;
if (!marked.test(launcher)) throw new Error(`${LAUNCHER}: the brand marker comments are missing`);
writeFileSync(join(apps, LAUNCHER), launcher.replace(marked, (_, open, close) => `${open}${master.text}${close}`));
console.log(relative(process.cwd(), join(apps, LAUNCHER)));
