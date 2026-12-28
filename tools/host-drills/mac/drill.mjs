// One drill in one container, as the Mac account: node drill.mjs <drill> <old host version> <new version>. Each check prints
// PASS/FAIL with its time; a failure keeps the evidence (page picture, operation log) in /run/rig/out.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';

const [drill, OLD, NEW] = process.argv.slice(2), BROKEN = '0.3.0-dev.20991231.8', NEXT = '0.3.0-dev.20991231.9', LAST = '0.3.0-dev.20991231.10';
const home = '/home/mac', install = join(home, '.local/lib/polyforge'), state = join(home, '.local/state/polyforge/station'), host = join(state, 'host');
const RUN = '/run/rig', OUT = join(RUN, 'out'), PAGE = '127.0.0.1:30143', LAUNCHER = 'renderer/index.html';
/** Where the app lives when it is to replace itself: a Mac app's folder, in one the account can write. */
const APPS = join(home, 'Applications'), APP = join(APPS, 'Polyforge Dev.app'), APP_EXE = 'Contents/MacOS/polyforge-client';
mkdirSync(OUT, { recursive: true });
const began = Date.now(), at = () => `${((Date.now() - began) / 1000).toFixed(0).padStart(4)}s`;
let failed = 0;
const note = text => console.log(`[${drill}] ${at()} ${text}`);
function check(name, ok, seen) {
  if (!ok) failed++;
  note(`${ok ? 'PASS' : 'FAIL'} ${name}${seen === undefined ? '' : ` — ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`}`);
  return ok;
}
const read = f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const json = f => { try { return JSON.parse(read(f)); } catch { return undefined; } };
const current = () => { try { return readlinkSync(join(install, 'current')).slice('releases/'.length); } catch { return ''; } };
const offer = v => writeFileSync(join(RUN, 'offer'), v), rate = v => writeFileSync(join(RUN, 'rate'), String(v));

async function until(what, seconds, probe, every = 250) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try { last = await probe(); if (last) return last; } catch (error) { last = String(error).slice(0, 300); }
    await sleep(every);
  }
  await shot(`timeout-${what.replace(/\W+/g, '-')}`);
  check(what, false, `等了 ${seconds}s：${JSON.stringify(last) ?? ''}`);
  throw new Error(`stop: ${what}`);
}

// The app.
let app;
async function ask(body) {
  const answer = await (await fetch('http://127.0.0.1:39999', { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })).json();
  if (answer.error) throw new Error(answer.error);
  return answer.value;
}
const main = code => ask({ code }), page = (code, where = PAGE) => ask({ page: where, code });
async function shot(name, where = PAGE) { for (const w of [where, LAUNCHER]) try { return await ask({ page: w, shot: join(OUT, `${name}.png`) }); } catch {} }
async function start(which) {
  app = spawn(which === 'app' ? join(APP, APP_EXE) : `/work/client-${which}/polyforge-client`, ['--no-sandbox', '--disable-gpu', '--password-store=basic'], { cwd: '/', detached: true,
    env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', DISPLAY: ':9', LANG: 'C.UTF-8' }, stdio: ['ignore', openSync(join(OUT, 'client.log'), 'a'), openSync(join(OUT, 'client.log'), 'a')] });
  app.gone = new Promise(done => app.once('exit', done));
  writeFileSync(join(RUN, 'app.pid'), String(app.pid));
  await until(`客户端（${which}）启动，主机列表出现`, 40, () => page(`!!document.querySelector('[data-action-key]')`, LAUNCHER));
}
async function quit() {
  await main('globalThis.saveCoverage(); electron.app.quit()').catch(() => {});
  if (await Promise.race([app.gone.then(() => true), sleep(110_000, false)])) return;
  check('客户端正常退出', false); process.kill(-app.pid, 'SIGKILL');
}
/** The Mac loses power: the app, hostop and every service end at once; the next start has another boot id. */
async function powerCut(reboot) {
  await main('globalThis.saveCoverage()').catch(() => {});
  for (let again = true; again;) {
    again = false;
    for (const pid of readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
      let exe; try { exe = readlinkSync(`/proc/${pid}/exe`); } catch { continue; }
      if (exe.startsWith('/work/client-') || exe.startsWith(`${install}/`)) { again = true; try { process.kill(Number(pid), 'SIGKILL'); } catch {} }
    }
    await sleep(50);
  }
  if (reboot) writeFileSync(join(RUN, 'boot'), `${randomUUID().toUpperCase()}\n`);
  await app.gone;
}
const click = (key, where = LAUNCHER) => page(`(() => { const b = document.querySelector('[data-action-key="${key}"]'); if (!b || b.disabled) return false; b.click(); return true; })()`, where);
const launcherText = () => page(`document.body.innerText`, LAUNCHER);
const card = () => page(`(() => { const c = document.querySelector('.native-host-update-card'); if (!c) return null; const r = c.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { text: c.innerText.replace(/\\s+/g, ' '), shown: r.width > 0 && c.contains(top), buttons: [...c.querySelectorAll('button')].map(b => b.innerText) }; })()`);
const cardClick = text => page(`(() => { const b = [...document.querySelectorAll('.native-host-update-card button')].find(b => b.innerText === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`);
async function openHost() {
  const pages = await main(`return electron.webContents.getAllWebContents().map(c => c.getURL())`);
  // Right after a start the host may not answer yet: the launcher says so and the user clicks 「打开」 again.
  if (!pages.some(u => u.includes(PAGE))) await until('点「打开」后出现主机页面', 60, async () => { await click('open:local'); await sleep(2500); return page('true'); });
  await until('主机页面载入', 60, () => page(`!!document.querySelector('.shell-session-list')`));
}

// The host, as another browser that signed in before the update sees it.
let cookie;
const get = (path, init = {}) => fetch(`http://${PAGE}${path}`, { ...init, headers: { origin: `http://${PAGE}`, ...cookie && { cookie }, ...init.headers }, signal: AbortSignal.timeout(5_000) });
const version = async () => (await (await get('/api/version')).json()).version;
async function signIn() {
  const answer = await get('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: read(join(host, 'host-key')).trim() }) });
  cookie = answer.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
}
const pf = (...args) => execFileSync(join(home, '.local/bin/pf'), args, { encoding: 'utf8', cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
const marker = `rehearsal-${Date.now().toString(36)}`;
const pageLogin = () => page(`fetch('/api/web-auth').then(r => r.json()).then(r => r.authenticated)`);
async function seed() {
  await signIn();
  mkdirSync(join(home, 'work'), { recursive: true });
  writeFileSync(join(home, 'memo.md'), `# ${marker}\n\nkept across the update\n`);
  try {
    const made = await get('/api/settings/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'create', profile: 'default', name: 'rehearsal' }) });
    if (!made.ok) throw new Error(`HTTP ${made.status} ${await made.text()}`);
    pf('remember', '--project', 'rehearsal', '--type', 'fact.note', `@${join(home, 'memo.md')}`);
  } catch (error) { note(`写入测试数据失败：${String(error.stderr ?? error).slice(0, 400)}`); }
}
async function whole(when, want) {
  check(`${when}：/api/version 是 ${want}`, await until(`${when}：/api/version`, 40, version) === want, await version());
  check(`${when}：另一个浏览器先前的登录还有效`, (await (await get('/api/web-auth')).json()).authenticated === true);
  let found = ''; try { found = pf('recall', '--project', 'rehearsal', marker); } catch (error) { found = String(error.stderr ?? error); }
  check(`${when}：先前写进本机 AIHub 的数据还在`, found.includes(marker), found.includes(marker) ? undefined : found.slice(0, 300));
  check(`${when}：current 指向 ${want}，没有留下进行中的操作和 hold`, current() === want && !existsSync(join(host, 'host-op.json')) && !existsSync(join(host, 'hold')), { current: current() });
}
const appLog = kind => read(join(RUN, 'app.jsonl')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.kind === kind).map(l => l.value);
/** Whether the host takes work, from its engine's own `host` topic. */
const paused = () => new Promise((done, fail) => request({ socketPath: join(state, 'engine/daemon.sock'), path: '/events?topics=host&wait=0s' }, async res => {
  let body = ''; for await (const c of res.setEncoding('utf8')) body += c;
  const found = [...body.matchAll(/"paused":(true|false)/g)].at(-1)?.[1]; done(found === undefined ? body.slice(0, 200) : found === 'true');
}).on('error', fail).end());
const last = () => json(join(host, 'host-op.last.json')), record = () => json(join(host, 'host-op.json'));
const events = id => read(join(host, 'ops', `${id}.jsonl`)).split('\n').filter(Boolean).map(l => JSON.parse(l));
const hostopPid = () => { const r = record(); return r?.pid; };
async function atStep(step, seconds = 120) { return until(`hostop 走到 ${step}`, seconds, () => { const r = record(); return r?.step === step && r; }, 15); }
const killHostop = () => { const pid = hostopPid(); process.kill(pid, 'SIGKILL'); return pid; };

async function firstInstall(which, v) {
  offer(v); await start(which);
  check('启动页的本机一行是「安装」', await until('启动页有安装按钮', 20, () => click('local:install')));
  await until(`首次安装 ${v} 完成`, 240, () => current() === v && !existsSync(join(host, 'host-op.json')) && last()?.to === v && events(last().id).at(-1)?.ev);
  check(`首次安装 ${v}`, events(last().id).at(-1).ev === 'committed', events(last().id).at(-1));
  await openHost(); await seed(); await whole('安装后', v);
}
/** The card on the host's own page: offered, clicked, its words written down until the operation ends. */
async function clickCard(v) {
  offer(v);
  await page(`location.reload()`); await sleep(1500); await openHost();
  const shown = await until(`页面上的更新浮框写着 ${v}`, 60, async () => { const c = await card(); return c?.text.includes(v) && c.shown && c; });
  await shot(`card-${v}`); note(`浮框：${shown.text}`);
  check('点「更新」', await cardClick('更新'));
}
async function follow(ev, seconds = 240) {
  const words = [], t = Date.now(), before = last()?.id;
  let end;
  await until(`更新结束（${ev}）`, seconds, async () => {
    const c = await card().catch(() => undefined), w = c?.text;
    if (w && w !== words.at(-1)) words.push(w);
    const l = last();
    if (l && l.id !== before && !record()) { end = events(l.id).at(-1); return true; }
    if (/更新失败/.test(w) && !record()) { end = { ev: 'failed', card: w }; return true; }
  }, 200);
  check(`结果 ${ev}`, end.ev === ev, end);
  note(`浮框依次写：${words.map(w => w.replace(/^(更新中|主机更新) ?/, '')).filter((w, i, a) => a.indexOf(w) === i).join(' → ')}`);
  note(`从点击到结束 ${((Date.now() - t) / 1000).toFixed(0)}s`);
  return words;
}
const item = text => `const i = tray.find(i => i.label.startsWith(${JSON.stringify(text)})); if (!i) return false; i.click(); return i.label;`;
const steps = id => events(id).filter(e => e.ev === 'start').map(e => e.step);
/** The interrupted operation `was` (its record at that moment) was the one that ended, in another hostop process. */
const tookOver = was => check('接着跑完的是被打断的那个操作', last().id === was.id && last().pid !== was.pid, `从 ${was.step} 接着跑`);
async function reloaded(v) {
  // The page refreshes itself once the update it followed committed: the app's version mark on it is the new one.
  await until('页面自己刷新，浮框收起', 60, async () => !await card() && await page(`!!document.querySelector('.shell-session-list')`));
  check('客户端页面的登录还在', await pageLogin() === true);
  await shot(`after-${v}`);
}

// The menu bar and the app's own dialogs.
const heads = from => [...new Set(appLog('tray').slice(from).map(t => t.items[0]))];
const mark = () => ({ tray: appLog('tray').length, notify: appLog('notify').length, dialog: appLog('dialog').length, op: last()?.id });
/** 「检查更新…」 in the app's menu; `answer` is the button its next question gets. */
const checkUpdates = answer => main(`${answer === undefined ? '' : `answers.push(${answer}); `}electron.Menu.getApplicationMenu().getMenuItemById("update-mac-client").click()`);
const said = async (what, from, seconds = 30) => until(`弹框写「${what}」`, seconds, () => appLog('dialog').slice(from).find(d => d.message.includes(what)));
/** The menu bar's 「更新本机主机到 v」, offered after 「检查更新…」 named it, followed to its end there. */
async function menuUpdate(v, ev, told) {
  offer(v); let from = mark(); await checkUpdates();
  const answer = await said(`本机主机还可以更新到 ${v}`, from.dialog); note(`弹框：${answer.message.replace(/\n/g, ' ')}`);
  from = mark();
  check(`点菜单栏「更新本机主机到 ${v}」`, await until(`菜单有 ${v}`, 20, () => main(item(`更新本机主机到 ${v}`))));
  await menuEnd(from, ev, told);
}
/** The operation begun after `from` ends as `ev`; the menu showed its steps, and one notification told of the end. */
async function menuEnd(from, ev, told) {
  await until(`更新结束（${ev}）`, 240, () => last()?.id !== from.op && !record());
  const end = events(last().id).at(-1); check(`结果 ${ev}`, end.ev === ev, end);
  await until('菜单回到「本机主机运行中」', 60, () => appLog('tray').at(-1).items[0] === '本机主机运行中');
  const seen = heads(from.tray); note(`菜单第一行依次写：${seen.join(' → ')}`);
  check('菜单显示过步骤', seen.some(h => /^主机操作进行中：./.test(h)));
  await sleep(4500); // two more looks of the app at the host's record: the same end is not told twice
  const notes = appLog('notify').slice(from.notify).filter(n => !n.includes('正在退避重启')); check('结束只通知一次', notes.length === 1 && notes[0].startsWith(told), notes);
  return seen;
}
/** The app in a new process that the drill did not start (macOS 「open」 did): followed by its pid. */
function takeApp() {
  const pid = Number(read(join(RUN, 'app.pid'))), there = () => { try { return !!readlinkSync(`/proc/${pid}/exe`); } catch { return false; } };
  app = { pid, exitCode: null, signalCode: null, gone: (async () => { while (there()) await sleep(200); })() };
}

/** 「更新」 from another login than the app's page: what that login sees, and what the app's menu shows meanwhile. */
async function phoneUpdate(v, ev, told, now) {
  await firstInstall('new', NEW);
  note(`—— 手机的登录点更新：${v}`);
  offer(v); await until(`更新接口给出 ${v}`, 20, async () => (await (await get('/api/host/update/candidate')).json())?.version === v);
  const from = mark(), words = []; rate(60_000_000);
  const answer = await get('/api/host/update', { method: 'POST' }); check('接受更新', answer.ok, answer.status);
  const end = await until(`手机看到结果 ${ev}`, 240, async () => {
    const p = await (await get('/api/host/update')).json(), d = p?.download;
    const word = d ? `下载 ${d.total ? Math.floor(d.received / d.total * 10) * 10 : '?'}%` : p?.events.at(-1)?.step; if (word && word !== words.at(-1)) words.push(word);
    return p && p.status !== 'running' && p;
  }, 200); rate('');
  note(`手机依次看到：${words.join(' → ')}`); check(`手机看到结果 ${ev}`, end.status === ev, end.status);
  check('手机看到过下载百分比和步骤', words.some(w => /^下载 \d/.test(w)) && words.some(w => !w.startsWith('下载')));
  await menuEnd(from, ev, told); await whole(ev === 'committed' ? '更新后' : '退回后', now);
  if (ev === 'rolled-back') check('退回过的版本不再提供', await (await get('/api/host/update/candidate')).json() === null);
}

const drills = {
  /** The new client first, then the old host from the menu bar. */
  async main() {
    cpSync('/work/client-old', join(APP, 'Contents/MacOS'), { recursive: true });
    await firstInstall('app', OLD);
    note('—— 先更新客户端：旧应用自己换成新版');
    const release = () => json(join(APP, 'Contents/MacOS/resources/release.json')).version;
    check('起步是旧应用', release() === json('/work/client-old/resources/release.json').version, release());
    writeFileSync(join(RUN, 'app-offer'), NEW); const before = mark(); await checkUpdates(1); await said(`Polyforge ${NEW} 可以安装了`, before.dialog);
    check('应用自己退出', await Promise.race([app.gone.then(() => true), sleep(150_000, false)]));
    await until('新版自己打开', 60, () => read(join(RUN, 'open.log')) && page(`!!document.querySelector('[data-action-key]')`, LAUNCHER)); takeApp();
    check('原位置是新版，没有留下 .new 和 .old', release() === NEW && readdirSync(APPS).join() === 'Polyforge Dev.app', [release(), readdirSync(APPS)]);
    await openHost(); await whole('换客户端后', OLD);
    check('换客户端后主机恢复接活', await paused() === false, { paused: await paused() });
    await sleep(3000); check('旧主机的页面能打开，客户端页面的登录还在', await pageLogin() === true); await shot('old-host-new-app');
    note(`—— 从菜单栏点：${OLD} → ${NEW}`);
    rate(60_000_000); const from = mark().tray; await menuUpdate(NEW, 'committed', '本机主机已更新。'); rate('');
    check('菜单显示过下载百分比', heads(from).some(h => /^正在下载更新… \d+%/.test(h)));
    await whole('更新后', NEW); note(`步骤：${steps(last().id).join(' ')}`);
    await page(`location.reload()`); await sleep(1500); await openHost(); check('刷新后客户端页面的登录还在', await pageLogin() === true);
    await sleep(3000); check('已是最新，没有浮框', !await card());
    note('—— 从这一版起，页面自己有浮框'); offer(NEXT);
    const found = await (await get('/api/host/update/candidate')).json(); check('Mac 主机自己的更新接口提供新版本', found?.version === NEXT, found);
    await page(`location.reload()`); await sleep(1500); await openHost();
    check('应用里的页面有浮框', !!await until('浮框', 30, async () => (await card())?.text.includes(NEXT)));
  },
  /** From the menu bar, a version that never comes up. */
  async mainbad() {
    await firstInstall('new', OLD); writeFileSync(join(RUN, 'app-offer'), NEW);
    note(`—— 新版起不来：${BROKEN}，从菜单栏点`);
    await menuUpdate(BROKEN, 'rolled-back', '本机主机更新失败，已回到原版本。'); await whole('退回后', OLD);
  },
  /** The old client against the new host's page. */
  async oldclient() {
    await firstInstall('old', NEW);
    note(`—— 旧客户端 + 新主机页面，${NEW} → ${NEXT}`);
    await clickCard(NEXT); await follow('committed'); await reloaded(NEXT); await whole('更新后', NEXT);
  },
  /** The new client and host; the download cut, a power cut in the middle, and 续跑 on the launcher. */
  async interrupted() {
    await firstInstall('new', NEW);
    note('—— 下载到一半断电');
    rate(20_000_000); await clickCard(NEXT);
    await until('下载走了一段', 40, async () => /正在下载 [1-9]\d?%/.test((await card())?.text ?? '')); note(`浮框：${(await card()).text}`);
    await powerCut(true); rate('');
    await start('new'); await openHost(); await whole('下载中断电后', NEW);
    note('—— 操作做到一半断电，重启后客户端自己接着跑');
    await clickCard(NEXT); let was = await atStep('migrate'); note(`断电（步骤 ${was.step}）`); await powerCut(true);
    await start('new');
    await until('重启后自动接着跑完', 200, () => !record() && last()?.to === NEXT && events(last().id).at(-1).ev);
    check('结果 committed', events(last().id).at(-1).ev === 'committed', events(last().id).at(-1));
    tookOver(was);
    await openHost(); await whole('续完后', NEXT);
    note('—— 又一次更新断电，重启后接着跑的 hostop 也没了：客户端自己再接上');
    await clickCard(LAST); was = await atStep('snapshot'); await powerCut(true);
    await start('new');
    const resumed = await until('重启后 hostop 接上', 60, () => { const r = record(); return r?.bootId === read(join(RUN, 'boot')).trim().toLowerCase() && r; }, 15);
    note(`再杀 hostop（步骤 ${resumed.step}）`); killHostop();
    // The reopened app follows this update and starts hostop again when it is gone, without 「续跑」.
    await until('自己接着跑完', 200, () => !record() && last()?.to === LAST && events(last().id).at(-1).ev);
    check('结果 committed', events(last().id).at(-1).ev === 'committed', events(last().id).at(-1));
    tookOver(was);
    await openHost(); await whole('续跑后', LAST);
    note('—— 用新版的 hostop 卸载：菜单栏「卸载本机主机」'); await main('answers.push(1)'); await until('菜单有卸载', 20, () => main(item('卸载本机主机')));
    await until('卸载结束', 200, () => !existsSync(join(install, 'current')) && !record());
    check('卸载后数据还在，服务停了', existsSync(join(state, 'aihub/data/aihub.db')) && !await version().catch(() => false));
  },
  /** Back to the version before by the menu: its page opens in the new app, and the menu brings the new version again. */
  async rollback() {
    await firstInstall('new', OLD); writeFileSync(join(RUN, 'app-offer'), NEW);
    await menuUpdate(NEW, 'committed', '本机主机已更新。'); await whole('更新后', NEW);
    note('—— 菜单栏「回到上一版本」'); const from = mark();
    check('点菜单', await until('菜单有回退', 20, () => main(item('回到上一版本'))));
    await until('回退结束', 200, () => !record() && last()?.id !== from.op && events(last().id).at(-1).ev);
    check('结果 committed', events(last().id).at(-1).ev === 'committed', events(last().id).at(-1)); await whole('回退后', OLD);
    await page(`location.reload()`); await sleep(1500); await openHost(); await sleep(3000);
    check('旧主机的页面在新应用里能打开，浮框提示可以更新', await pageLogin() === true && !!(await card())?.text.includes(NEW)); await shot('rolled-back-page');
    note('—— 再从菜单栏更新回来');
    await until('菜单回到「本机主机运行中」', 60, () => appLog('tray').at(-1).items[0] === '本机主机运行中');
    await menuUpdate(NEW, 'committed', '本机主机已更新。'); await whole('更新回来后', NEW);
  },
  /** Another login than the app's page updates the host. */
  phone: () => phoneUpdate(NEXT, 'committed', '本机主机已更新。', NEXT),
  /** The same to a version that never comes up. */
  phonebad: () => phoneUpdate(BROKEN, 'rolled-back', '本机主机更新失败，已回到原版本。', NEW),
  /** ⌘Q in the middle of an update, 「强制退出」, and the app opened again within two minutes. */
  async forcequit() {
    await firstInstall('new', NEW); await clickCard(NEXT); const was = await atStep('snapshot'), told = mark().notify;
    note(`⌘Q（步骤 ${was.step}）`); await main('globalThis.saveCoverage(); setTimeout(() => electron.app.quit(), 0)');
    const text = await until('退出画面写原因，有「强制退出」', 40, async () => { const t = await launcherText(); return /主机操作进行中，请等它完成后再退出。/.test(t) && /强制退出/.test(t) && t; }, 50);
    note(`退出画面：${text.replace(/\s+/g, ' ').slice(0, 160)}`); await shot('force-quit', LAUNCHER);
    await page(`[...document.querySelectorAll('button')].find(b => b.innerText === '强制退出').click()`, LAUNCHER).catch(() => {});
    check('应用退出了', await Promise.race([app.gone.then(() => true), sleep(15_000, false)])); check('更新还没做完', !!record(), record()?.step);
    await sleep(10_000); note('—— 重开应用'); await start('new');
    await until('更新自己做完', 200, () => !record() && last()?.id === was.id);
    check('结果 committed', events(was.id).at(-1).ev === 'committed', events(was.id).at(-1));
    await openHost(); await whole('重开后', NEXT);
    await sleep(4500); const notes = appLog('notify').slice(told); check('结束只通知一次', notes.length === 1 && notes[0].startsWith('本机主机已更新。'), notes);
  },
  /** The app replaces itself: nothing changes when it is put off, refused, cancelled or cannot be written; then the real one. */
  async selfupdate() {
    cpSync('/work/client-new', join(APP, 'Contents/MacOS'), { recursive: true });
    await firstInstall('app', NEW); writeFileSync(join(RUN, 'app-offer'), NEXT);
    const release = () => json(join(APP, 'Contents/MacOS/resources/release.json')).version, dock = () => appLog('dock');
    const same = async what => {
      await until(`${what}：菜单回到「本机主机运行中」`, 30, () => appLog('tray').at(-1).items[0] === '本机主机运行中');
      check(`${what}：应用还是原来那个，没有留下东西`, app.exitCode === null && release() === NEW && readdirSync(APPS).join() === 'Polyforge Dev.app' && !readdirSync('/tmp').some(f => f.startsWith('polyforge-app-')), readdirSync(APPS));
      check(`${what}：主机照常接活，Dock 进度条收起`, await paused() === false && (dock().at(-1) ?? -1) === -1);
    };
    const idle = () => until('「检查更新…」又能点', 20, () => main(`return electron.Menu.getApplicationMenu().getMenuItemById("update-mac-client").enabled`));
    note('—— 选「稍后」'); let from = mark(); await checkUpdates(0); const offered = await said(`Polyforge ${NEXT} 可以安装了`, from.dialog); check('选的是「稍后」', offered.answer === '稍后');
    await idle(); await same('稍后'); check('稍后：没有下载', !/\.dmg/.test(read(join(RUN, 'channel.log'))));
    note('—— 校验值不对'); writeFileSync(join(RUN, 'app-bad'), ''); from = mark(); await checkUpdates(1);
    note(`弹框：${(await said('校验失败', from.dialog, 60)).message.replace(/\n/g, ' ')}`); check('写明旧版还能用', /现在的版本还能用/.test(appLog('dialog').at(-1).message)); await idle(); await same('校验值不对');
    rmSync(join(RUN, 'app-bad'));
    note('—— 应用所在的文件夹不能写'); chmodSync(APPS, 0o555); from = mark(); await checkUpdates(1);
    note(`弹框：${(await said('无法把新版本放到', from.dialog, 60)).message.replace(/\n/g, ' ')}`); await idle(); chmodSync(APPS, 0o755); await same('不能写');
    note('—— 下载中点「取消更新」'); rate(20_000_000); from = mark(); await checkUpdates(1);
    note(`菜单：${await until('菜单有下载百分比', 40, () => appLog('tray').at(-1).items.find(i => /^正在下载应用更新… [1-9]\d?%/.test(i)))}`);
    check('下载时主机照常接活', await paused() === false); check('点「取消更新」', !!await main(item('取消更新'))); rate(''); await idle(); await same('取消');
    check('取消后不弹失败', appLog('dialog').slice(from.dialog).length === 1, appLog('dialog').slice(from.dialog).map(d => d.message));
    note('—— 新版已放好、还没换的时候点「取消更新」'); writeFileSync(join(RUN, 'ditto-slow'), ''); from = mark(); await checkUpdates(1);
    await until('新版已放到旁边', 60, () => existsSync(join(APPS, 'Polyforge Dev.app.new/Contents/MacOS/resources/client.asar'))); await sleep(2000);
    check('点「取消更新」', !!await main(item('取消更新'))); await idle(); rmSync(join(RUN, 'ditto-slow')); await same('放好后取消');
    note('—— 真的更新'); rate(100_000_000); from = mark(); const docked = dock().length; await checkUpdates(1);
    check('应用自己退出', await Promise.race([app.gone.then(() => true), sleep(150_000, false)])); rate('');
    const seen = heads(from.tray); note(`菜单第一行依次写：${seen.join(' → ')}`);
    check('菜单显示过百分比和「正在准备应用更新…」', seen.some(h => /^正在下载应用更新… \d+%/.test(h)) && seen.includes('正在准备应用更新…'));
    check('Dock 图标有过进度条', dock().slice(docked).some(v => v > 0 && v < 1));
    await until('新版自己打开', 60, () => read(join(RUN, 'open.log')) && page(`!!document.querySelector('[data-action-key]')`, LAUNCHER)); takeApp();
    check('旧应用退出后才打开，只打开一次', read(join(RUN, 'open.log')) === `ended ${APP}\n`, read(join(RUN, 'open.log')));
    check('原位置是新版', release() === NEXT, release()); check('正在跑的就是原位置那个', readlinkSync(`/proc/${app.pid}/exe`) === join(APP, APP_EXE), readlinkSync(`/proc/${app.pid}/exe`));
    check('.new 和 .old 都不在', readdirSync(APPS).join() === 'Polyforge Dev.app', readdirSync(APPS));
    await openHost(); await whole('换应用后', NEW); check('主机恢复接活', await paused() === false);
    from = mark(); await checkUpdates(); await said(`Mac 应用已是最新版本（${NEXT}）`, from.dialog); check('新版认得自己是新版', true);
  },
};

rate(''); offer('');
const channel = spawn(process.execPath, ['/rig/channel.mjs'], { stdio: 'inherit' });
const screen = spawn('/usr/bin/Xvfb', [':9', '-screen', '0', '1400x900x24'], { stdio: 'ignore' });
await sleep(1000);
try { await drills[drill](); }
catch (error) { if (!String(error).includes('stop:')) check('演练没有跑完', false, String(error?.stack ?? error).slice(0, 600)); }
await shot('end'); if (app && app.exitCode === null && app.signalCode === null) await quit();
for (const [from, to] of [[join(RUN, 'app.jsonl'), 'app.jsonl'], [join(RUN, 'channel.log'), 'channel.log'], [join(host, 'logs/hostop.log'), 'hostop.log'], [join(host, 'logs/station.log'), 'station.log']]) if (existsSync(from)) copyFileSync(from, join(OUT, to));
mkdirSync(join(OUT, 'ops'), { recursive: true }); if (existsSync(join(host, 'ops'))) for (const f of readdirSync(join(host, 'ops'))) copyFileSync(join(host, 'ops', f), join(OUT, 'ops', f));
for (const line of read(join(RUN, 'app.jsonl')).split('\n').filter(Boolean).map(l => JSON.parse(l))) if (['uncaught', 'unhandled', 'preload-error'].includes(line.kind)) check(`客户端没有未处理的错误`, false, String(line.value).slice(0, 400));
note(failed ? `${failed} 项失败` : '全部通过'); channel.kill(); screen.kill();
process.exit(failed ? 1 : 0);
