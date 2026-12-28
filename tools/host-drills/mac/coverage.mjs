// What only a Mac runs, and which of it these drills did not reach: node coverage.mjs <new version>, over /out/*/cov.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
const version = process.argv[2], hash = text => createHash('sha256').update(text).digest('hex');
const packed = v => execFileSync('tar', ['-xOf', `/work/pkg/${v}.tar`, 'hostop/hostop.mjs'], { encoding: 'utf8', maxBuffer: 1 << 26 });
const hostop = packed(version), same = new Set(readdirSync('/work/pkg').filter(f => f.endsWith('.tar')).map(f => f.slice(0, -4)).filter(v => hash(packed(v)) === hash(hostop)));
const asar = readFileSync('/work/client-new/resources/client.asar'), size = asar.readUInt32LE(12), head = JSON.parse(asar.subarray(16, 16 + size)), base = 8 + asar.readUInt32LE(4);
const entry = head.files.out.files.main.files['index.js'], app = asar.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString('utf8');
function reached(source, wanted) {
  const hit = new Uint8Array(source.length); let runs = 0;
  for (const drill of readdirSync('/out')) {
    let files = []; try { files = readdirSync(`/out/${drill}/cov`); } catch { continue; }
    for (const file of files) {
      let result; try { ({ result } = JSON.parse(readFileSync(`/out/${drill}/cov/${file}`, 'utf8'))); } catch { continue; }
      for (const script of result.filter(s => wanted(s.url))) {
        runs++; const now = new Uint8Array(source.length);
        for (const { ranges } of script.functions) for (const r of ranges) now.fill(r.count ? 1 : 0, r.startOffset, r.endOffset);
        for (let i = 0; i < hit.length; i++) hit[i] |= now[i];
      }
    }
  }
  return { hit, runs };
}
function report(title, source, { hit, runs }, regions) {
  console.log(`\n== ${title}（${runs} 个进程）==`);
  for (const [start, end, name] of regions) {
    const missed = [];
    for (let i = start; i < end; i++) {
      if (hit[i]) continue;
      let j = i; while (j < end && !hit[j]) j++;
      const text = source.slice(i, j).replace(/\s+/g, ' ').trim();
      if (/\w/.test(text)) missed.push(`第 ${source.slice(0, i).split('\n').length} 行：${text.slice(0, 220)}`);
      i = j;
    }
    console.log(missed.length ? `${name}：没跑到 ${missed.length} 处\n  ${missed.join('\n  ')}` : `${name}：全部跑到`);
  }
}
/** Top-level functions by name, each to the line that closes it at its own indentation. */
function functions(source, names) {
  return names.map(name => {
    const m = new RegExp(`^( *)(?:async )?(?:function\\*? ${name}\\b|(?:const|var|let) ${name} =|${name} = (?:async )?(?:\\(|function))`, 'm').exec(source);
    if (!m) return [0, 0, `${name}（没有找到）`];
    const line = source.indexOf('\n', m.index), one = source.slice(m.index, line);
    const end = /[;}]$/.test(one) && !/[{(]$/.test(one) ? line : source.indexOf(`\n${m[1]}}`, m.index) + 2 + m[1].length;
    return [m.index, end, name];
  });
}
/** Lines outside those functions that ask whether this is the Mac's host. */
function lines(source, pattern, but) {
  const found = []; let at = 0;
  for (const line of source.split('\n')) {
    if (pattern.test(line) && !but.some(([a, b]) => at >= a && at < b)) found.push([at, at + line.length, `行 ${line.trim().slice(0, 90)}`]);
    at += line.length + 1;
  }
  return found;
}
const op = functions(hostop, ['darwinAccount', 'darwinServices', 'darwinRead', 'darwinPidStart', 'isHostOpOwnerAlive', 'lockCommand', 'withHostOpLock', 'darwinUninstallPlatform', 'main']);
report(`hostop.mjs ${[...same].join(' ')}`, hostop, reached(hostop, url => [...same].some(v => url.includes(`/releases/${v}/hostop/hostop.mjs`))),
  [...op, ...lines(hostop, /\bdarwin\b|\bmac\b|[!(&|? ]app\b(?= *[?&|)])|!app\b/, op)]);
report('客户端主进程（新版）', app, reached(app, url => /(client-new|\.app\/Contents\/MacOS)\/resources\/client\.asar\/out\/main\/index\.js/.test(url)),
  functions(app, ['resumeInterruptedOp', 'stuckHostOp', 'hostOpFailCode', 'cleanupInterruptedOp', 'clearStaleChildren', 'startDarwinHost', 'superviseDarwinHost', 'superviseHost', 'prepareHostRelease', 'createAppUpdate', 'prepareApp', 'replaceApp',
    'macAihubPort', 'darwinOp', 'localHostOffer', 'readDarwinOp', 'darwinLocalHost', 'readNativeHostCatalogue', 'newestOnChannels', 'fetchEnvelope', 'localHostAction']));
