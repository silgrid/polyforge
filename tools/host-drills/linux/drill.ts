// One route of one kind of install of a remote Linux host that updates itself, in one throwaway container; run.sh starts them all.
//   drill.ts --mode root|user --route card|manage-old|manage-new --old <tar> --new <tar> --raw <dir> [--only a,b]
// card updates from the old page's card, then does every part from the new version on; the two manage routes only update old to new.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as L from './lib.ts';
import { browser, type Tab } from './pages.ts';

const { values: o } = parseArgs({ options: { mode: { type: 'string' }, route: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, raw: { type: 'string' }, only: { type: 'string' }, tag: { type: 'string' } } });
const mode = o.mode!, route = o.route!, user = mode === 'root' ? 'root' : 'pfu', name = `polyforge-drill-${L.ID}-${mode}-${route}${o.tag ?? ''}`;
const raw = o.raw!, work = join(L.TMP, name), { say, check, checks } = L.logger(raw, `${mode}/${route}${o.tag ?? ''}`);
const want = (part: string) => !o.only || o.only.split(',').includes(part);
const { sleep } = L, oldMeta = L.pkgVersion(o.old!), newMeta = L.pkgVersion(o.new!), OLD = oldMeta.version, NEW = newMeta.version;
const at = /^(.*\.)(\d+)$/.exec(NEW)!; let bump = Number(at[2]); const nextVersion = () => at[1] + ++bump;
rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });

const newSrc = L.sourceOf(newMeta.commit), oldSrc = L.sourceOf(oldMeta.commit);
const channel = await L.fakeChannel(newSrc), b = L.runBox(name, user), h = L.hostOf(b), origin = `https://${b.ip}:8443`;
const web = await browser(), tabs: Tab[] = [];
let host = '', phone = '';
const get = (path: string, cookie = host) => L.https(origin, 'GET', path, { cookie }), post = (path: string, body?: unknown, cookie = host) => L.https(origin, 'POST', path, { cookie, body, timeout: 30_000 });
const version = async () => (await get('/api/version')).body.version as string;
const up = async (limit = 60_000) => { for (const end = Date.now() + limit; Date.now() < end; await sleep(200)) if (await get('/api/version').then(r => r.status === 200, () => false)) return; throw new Error('主机没有起来'); };
const candidate = async () => (await get('/api/host/update/candidate')).body as { version: string } | null;
let before = '';
/** Remembers the last operation's id, before the click that starts the next. */
const mark = async () => { before = (await progress().catch(() => null))?.op.id ?? ''; };
const progress = async (cookie = host) => (await get('/api/host/update', cookie)).body as any;
/** Follows the operation to its end as the page does, the host's restart included. */
async function follow(cookie = host, limit = 260_000) {
  const seen: any[] = [], old = before;
  for (const end = Date.now() + limit; Date.now() < end; await sleep(100)) { const p = await progress(cookie).catch(() => undefined); if (p && p.op.id !== old) { seen.push(p); if (p.status !== 'running') return { end: p, seen }; } }
  throw new Error('更新等不到结束 ' + JSON.stringify(seen.at(-1)));
}
const phoneAgent = { name: '演练手机', platform: 'web' };
async function logins(where: string) {
  const [v, a, p, d] = [await version(), await get('/api/web-auth'), await get('/api/web-auth', phone), await get('/api/devices', phone)];
  check(`${where}：主机登录和配对设备都还有效`, a.body.authenticated === true && p.body.authenticated === true && !!p.body.device && d.status === 200, { version: v, host: a.body.authenticated, phone: p.body.authenticated, device: !!p.body.device, phoneApi: d.status });
}
const pf = (script: string) => b.sh(`cd /workspace/w1 && ${script.replaceAll('$PF', h.pf)}`);
const ticket = (slug: string) => JSON.parse(pf(`$PF --json file show '${slug}'`)) as { id: string; status: string };
const run = (slug: string) => JSON.parse(pf(`$PF --json run show '${slug}'`));
let chat = '', tickets = 0;
function newTicket() {
  pf(`$PF --json file create --project workstation --goal 演练工单 --bundle drillwork --content '## 验收
- AC1 做完。
' >/dev/null && $PF submit 'workstation#${tickets + 1}' --allow-no-acceptance >/dev/null`);
  return `workstation#${++tickets}`;
}
async function until(what: string, ok: () => boolean | Promise<boolean>, limit = 30_000) { for (const end = Date.now() + limit; Date.now() < end; await sleep(300)) { try { if (await ok()) return true; } catch {} } check(what, false, '等不到'); return false; }
const history = async (id = chat) => JSON.stringify((await get(`/api/sessions/${id}`)).body);
const stepPid = () => b.dx(['pgrep', '-f', 'local/bin/pi .*--session-id']).stdout.trim().split('\n');

/** The old host, installed over real SSH, signed in and paired, with a workspace, a setting, a finished ticket and a chat. */
async function installOld() {
  const url = channel.plain(OLD, o.old!), sha256 = L.sha256(o.old!), offer = { version: OLD, sha256, url };
  let latest = offer; const pc = await L.desktop(oldSrc, OLD, join(work, 'pc-old'), b, () => latest);
  const t = Date.now();
  await pc.must({ action: 'check', full: true });
  await pc.must({ action: 'start', start: { kind: 'install', version: OLD, address: b.ip } });
  const end = await pc.follow(); check(`装好 ${OLD}`, end.status === 'committed', `${((Date.now() - t) / 1000).toFixed(0)} 秒`);
  await pc.must({ action: 'open', name: 'drill' });
  const key = b.sh(`cat ${h.H}/host-key`);
  host = (await post('/api/web-auth', { password: key }, '')).cookie;
  const link = /#v1\.([A-Za-z0-9_-]{43})/.exec((await post('/api/devices/pairing', {})).body.url ?? '')?.[1];
  phone = (await post('/api/devices/claim', { ticket: link, ...phoneAgent }, '')).cookie;
  b.sh(`mkdir -p ${h.home}/.local/bin ${h.state}/engine/custom-workflows; mkdir -p /tmp/drill`); b.sh(`mkdir -p /workspace/w1 && chown ${user} /workspace/w1 && chown ${user} /tmp/drill`, 'root');
  execFileSync('docker', ['cp', '-q', join(L.here, 'inside/pi'), `${name}:${h.home}/.local/bin/pi`]);
  execFileSync('docker', ['cp', '-q', join(L.here, 'inside/killat.cjs'), `${name}:/tmp/killat.cjs`]);
  execFileSync('docker', ['cp', '-q', join(L.here, 'inside/lane/drillwork'), `${name}:${h.state}/engine/custom-workflows/drillwork`]);
  b.sh(`chown -R ${user} ${h.home}/.local/bin/pi ${h.state}/engine/custom-workflows; chmod 755 ${h.home}/.local/bin/pi; chmod 644 /tmp/killat.cjs`, 'root');
  b.sh(`cat >> ${h.state}/config/config.toml <<'T'\n\n[host]\ndefault_models = ["pi:fixture/drill"]\n\n[workspace."/workspace/w1"]\nname = "w1"\n\n[workspace."/workspace/w1".project.workstation]\nhub = "default"\nT`);
  await restartStation(); await until('工作空间接上', () => pf('$PF watch --host').includes('/workspace/w1'));
  b.sh('touch /tmp/drill/step-go /tmp/drill/chat-go'); const one = newTicket();
  await until('旧版上的票做完', () => ticket(one).status === 'done');
  chat = (await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: '/workspace/w1' })).body.sessionId;
  await post(`/api/agent/${chat}`, { type: 'prompt', message: '升级前的话' });
  await until('旧版上的会话答完', async () => (await history()).includes('收到。'));
  return { pc, offer: (next: typeof offer) => { latest = next; } };
}
async function restartStation() {
  const pid = h.read(`${h.H}/supervisor.json`).services.station.pid; b.sh(`kill ${pid}`);
  await until('主机服务重启', () => { const s = h.read(`${h.H}/supervisor.json`).services.station; return !!s && s.pid !== pid; }); await up();
}
async function dataKept(where: string) {
  await logins(where);
  const ws = JSON.stringify((await get('/api/workspaces')).body), said = await history();
  check(`${where}：工作空间、设置、票、会话都还在`, ws.includes('/workspace/w1') && ticket('workstation#1').status === 'done' && said.includes('升级前的话') && said.includes('收到。') && b.sh(`cat ${h.state}/config/config.toml`).includes('pi:fixture/drill'), { ticket1: ticket('workstation#1').status, chat: said.includes('升级前的话') });
}
const lastOp = () => (h.read(`${h.H}/host-op.last.json`) as { id: string }).id;

async function oldToNew(pc: L.Desktop, setOffer: (x: any) => void) {
  const offer = { version: NEW, sha256: L.sha256(o.new!), url: channel.plain(NEW, o.new!) }; setOffer(offer);
  // An older version and its package are gone after the update; every snapshot stays.
  const gone = '0.3.0-dev.20261201.1', shots = () => b.sh(`ls ${h.state}/aihub/snapshots 2>/dev/null || true`).split('\n').filter(Boolean);
  b.sh(`mkdir -p ${h.install}/releases/${gone} ${h.install}/releases/.dl && echo x > ${h.install}/releases/${gone}/f && echo x > ${h.install}/releases/.dl/${gone}.tar`); const before = shots();
  const outage = L.watchOutage(origin), t = Date.now(); let texts: string[] = [];
  if (route === 'card') {
    // The phone clicks on the old version's page; the host fetches the untouched new package itself.
    await patchChannel(o.old!, OLD); channel.publish(NEW, o.new!); channel.state.behaviour = { mode: 'ok' };
    const tab = await web.open(origin, phone, { phone: true });
    const card = await tab.showCard(60_000); check('旧页面（手机）的浮框提示新版', card.includes(NEW), card); await tab.shot(join(raw, `1-旧页面浮框.png`));
    const loads = tab.loads(); let over = false; const seen = tab.follow(() => over); await tab.click();
    await until('旧页面更新后自动刷新', () => tab.loads() > loads, 180_000); over = true; await seen; texts = tab.texts;
    await tab.page.locator('.app-shell').waitFor({ timeout: 20_000 }); await sleep(3000); check('更新后新页面正常打开，不再提示', await tab.card.count() === 0 && tab.errors.length === 0, tab.errors); await tab.close();
  } else {
    const mine = route === 'manage-old' ? pc : await L.desktop(newSrc, NEW, join(work, 'pc-new'), b, () => offer);
    const seen = await mine.must({ action: 'check', full: true }); check('主机管理列出新版', seen.check.versions.some((v: any) => v.version === NEW && !v.incompatible), seen.check.versions);
    await mine.must({ action: 'start', start: { kind: 'upgrade', version: NEW } });
    const end = await mine.follow(); texts = mine.stages; check('主机管理的升级走完', end.status === 'committed', end.status);
    await mine.must({ action: 'open', name: 'drill', savedId: mine.rows[0]?.id });
  }
  await up(); const seconds = ((Date.now() - t) / 1000).toFixed(0), out = await outage();
  check(`${OLD} → ${NEW}（${route}）`, await version() === NEW && h.current() === NEW, { 总秒数: seconds, 页面断开秒: out, ...h.times(lastOp()), 看到的步骤: texts.join(' / ') });
  await dataKept('升到新版后'); say('磁盘', h.releases());
  const left = () => b.sh(`ls ${h.install}/releases; ls ${h.install}/releases/.dl 2>/dev/null || true`).split('\n').filter(Boolean);
  await until('旧版本清掉', () => !left().some(f => f.startsWith(gone)), 15_000).catch(() => undefined);
  check('更新后只留当前版和上一版，旧安装包清掉', [OLD, NEW].every(v => left().includes(v)) && !left().some(f => f.startsWith(gone) || f.endsWith('.tar')), left());
  check('更新前的快照都还在', before.every(f => shots().includes(f)), shots());
}

// From the new version on.
let tree = '', pc2!: L.Desktop;
/** Makes this host's own copy of the station read and trust the stand-in channel. */
async function patchChannel(tar: string, v: string) {
  const from = join(work, `tree-${v}`); mkdirSync(from); execFileSync('tar', ['-xf', tar, '--no-same-owner', '-C', from]);
  const patched = join(work, `patched-${v}`); mkdirSync(patched); execFileSync('cp', [join(from, 'station/station.mjs'), patched]); channel.redirect(patched);
  const dir = `${h.install}/releases/${v}/station`;
  for (const f of ['station.mjs', 'update-channel.mjs']) execFileSync('docker', ['cp', '-q', join(patched, f), `${name}:${dir}/${f}`]);
  b.sh(`chown ${user} ${dir}/station.mjs ${dir}/update-channel.mjs; chmod 644 ${dir}/station.mjs ${dir}/update-channel.mjs`, 'root');
  await restartStation(); return from;
}
async function useFakeChannel() { tree = await patchChannel(o.new!, NEW); pc2 = await L.desktop(newSrc, NEW, join(work, 'pc-new'), b, () => null); }
let lastTar = '';
function release(change?: (dir: string) => void) {
  if (lastTar) rmSync(lastTar, { force: true });
  const v = nextVersion(); lastTar = L.stamp(tree, NEW, v, work, channel, change); channel.publish(v, lastTar); channel.state.behaviour = { mode: 'ok' }; return v;
}
const start = async (cookie = host) => { await mark(); const r = await post('/api/host/update', undefined, cookie); if (r.status !== 200) throw new Error('点更新被拒 ' + JSON.stringify(r)); };

async function twoDevices() {
  const v = release(); channel.state.behaviour = { mode: 'ok', bytesPerSec: 45e6 };
  const idle = await web.open(origin, host); tabs.push(idle);
  await idle.page.getByText('升级前的话').first().click({ timeout: 20_000 }).catch(() => {}); // a chat stays open on it
  const say1 = async (text: string) => { const pane = idle.page.locator('.conversation-pane'), box = pane.getByRole('textbox', { name: '消息', exact: true }), answers = await pane.getByText('收到。', { exact: true }).count();
    await box.fill(text, { timeout: 15_000 }); await box.press('Enter'); return until(`页面里发「${text}」`, async () => await pane.getByText(text, { exact: true }).count() > 0 && await pane.getByText('收到。', { exact: true }).count() > answers, 40_000); };
  const watched = await say1('更新前从页面发的话');
  const pcTab = await web.open(origin, host), phoneTab = await web.open(origin, phone, { phone: true });
  const [a, c] = [await pcTab.showCard(), await phoneTab.showCard()];
  check('电脑和手机的浮框都提示更高一版', a.includes(v) && c.includes(v), c); await pcTab.shot(join(raw, '2-浮框-电脑.png')); await phoneTab.shot(join(raw, '2-浮框-手机.png'));
  const before = h.ops().length, hits = channel.hits.length, idleLoads = idle.loads(), outage = L.watchOutage(origin), t = Date.now(); let over = false;
  const loads = [pcTab.loads(), phoneTab.loads()], seen = [pcTab.follow(() => over), phoneTab.follow(() => over)];
  await mark(); await Promise.all([pcTab.click(), phoneTab.click()]);
  setTimeout(() => { void pcTab.shot(join(raw, '3-下载中-电脑.png')); void phoneTab.shot(join(raw, '3-下载中-手机.png')); }, 2600);
  const followed = follow(phone);
  await until('两边页面更新后都自动刷新', () => pcTab.loads() > loads[0] && phoneTab.loads() > loads[1], 180_000); over = true; await Promise.all(seen);
  const { end, seen: all } = await followed, out = await outage(), downloads = channel.hits.slice(hits).filter(x => x.path.endsWith('.tar')).length;
  const percent = [...new Set(all.filter(p => p.download?.total).map(p => Math.floor(p.download.received / p.download.total * 100)))];
  check('更新走完，/api/version 是新版本', end.status === 'committed' && await version() === v, { version: v, 总秒数: ((Date.now() - t) / 1000).toFixed(0), ...h.times(end.op.id), 页面断开秒: out });
  check('下载有进度', percent.length > 5 && pcTab.texts.some(x => /正在下载 \d+%/.test(x)), { 接口给过的百分比个数: percent.length, 电脑: pcTab.texts.join(' / ') }); say('手机浮框写过', phoneTab.texts.join(' / '));
  check('停服务少于 10 秒', h.times(end.op.id).stopMs < 10_000, h.times(end.op.id));
  check('两台设备同时点只跑一次', h.ops().length === before + 1 && downloads === 1 && new Set(all.map(p => p.op.id)).size === 1, { 新增操作: h.ops().length - before, 下载次数: downloads });
  await logins('自己更新后'); await sleep(2500); check('更新完不再提示', await candidate() === null && await pcTab.card.count() === 0);
  // The page nobody clicked on: without a reload it connects again and takes new messages.
  const live = watched && await say1(`更新后从页面发的话`);
  check('一直开着的页面连接恢复，不刷新就能接着发话、收到回答', live && idle.loads() === idleLoads, { 会话打开了: watched, 事件流: idle.streams.length }); await idle.shot(join(raw, '4-一直开着的页面.png'));
  for (const x of [idle, pcTab, phoneTab]) await x.close();
}
async function broken() {
  const from = await version(), v = release(dir => { const f = join(dir, 'station/station.mjs'); rmSync(f); execFileSync('sh', ['-c', 'echo "process.exit(1);" > "$1"', 'x', f]); });
  const outage = L.watchOutage(origin), t = Date.now(); const tab = await web.open(origin, host); await tab.showCard(); let over = false; const seen = tab.follow(() => over); await mark(); await tab.click();
  const { end } = await follow(); await sleep(3000); over = true; await seen; const out = await outage();
  check('更高一版起不来，自动退回', end.status === 'rolled-back' && await version() === from && h.current() === from, { 总秒数: ((Date.now() - t) / 1000).toFixed(0), 页面断开秒: out, 原因: end.events.find((e: any) => e.ev === 'fail')?.code, 浮框最后一句: tab.texts.at(-1) });
  await tab.shot(join(raw, '5-退回.png')); await dataKept('退回后');
  const late = await post('/api/host/update'); check('不再提示那个版本，再点也不跑', await candidate() === null && late.status === 409, late.body);
  await tab.page.reload(); await sleep(4000); check('重开页面没有浮框', await tab.card.count() === 0); await tab.close();
  await post(`/api/agent/${chat}`, { type: 'prompt', message: '退回后的话' }); check('退回后主机照常能用', await until('退回后会话', async () => (await history()).includes('退回后的话')));
}
async function badNetwork() {
  const v = release(), from = await version();
  for (const [kind, why] of [['cut', '下载到一半连接断开'], ['stall', '下载到一半没有数据了（像拔网线）']] as const) {
    channel.state.behaviour = { mode: kind, at: 0.4 }; const tab = await web.open(origin, host); await tab.showCard(); let over = false; const seen = tab.follow(() => over), t = Date.now(); await mark(); await tab.click();
    const { end } = await follow(); await sleep(2500); over = true; await seen;
    check(`${why}：写出原因，主机没有变化`, end.status === 'failed' && !!end.reason && tab.texts.at(-1) === end.reason && await version() === from, { 秒: ((Date.now() - t) / 1000).toFixed(0), 浮框: tab.texts.at(-1) }); await tab.shot(join(raw, `6-${kind}.png`));
    await tab.page.reload(); check(`${why}：重开页面又能点`, (await tab.showCard()).includes(v)); await tab.close();
  }
  // The station restarts half way through a download: that download is void, the offer stays.
  channel.state.behaviour = { mode: 'ok', bytesPerSec: 20e6 }; await start(); await until('下载开始', async () => (await progress())?.download?.received > 0); const t = Date.now(); await restartStation();
  check('下载到一半主机服务重启：不拖住退出，候选照常', (await candidate())?.version === v, { 重启秒: ((Date.now() - t) / 1000).toFixed(1), 进度: (await progress())?.status ?? null });
  say('下载残留', b.sh(`ls -la ${h.install}/releases ${h.install}/releases/.dl`));
  channel.state.behaviour = { mode: 'ok' }; await start(); const { end } = await follow(); check('网好了再点就更新完', end.status === 'committed' && await version() === v, h.times(end.op.id));
  check('下载残留清掉了', b.sh(`ls ${h.install}/releases/.dl; ls ${h.install}/releases | grep partial || true`).split('\n').every(f => !f.includes('partial')), b.sh(`ls ${h.install}/releases/.dl`));
}
async function killed() {
  for (const step of ['pause', 'stop', 'snapshot', 'migrate', 'verify']) {
    const from = await version(), v = release(), kill = spawn('docker', ['exec', '-u', user, name, '/usr/local/bin/node', '/tmp/killat.cjs', `${h.H}/host-op.json`, step]); let hit = ''; kill.stdout.on('data', x => hit += x);
    await sleep(400); await start(); await new Promise(r => kill.on('exit', r)); await sleep(4000);
    const opens = await get('/api/version').then(r => r.status === 200, () => false); let words = '主机停着，页面打不开';
    if (opens) { const tab = await web.open(origin, host); words = await tab.showCard().catch(() => '没有浮框'); await tab.shot(join(raw, `7-中断-${step}.png`)); await tab.close(); const p = await progress(), again = await post('/api/host/update');
      check(`杀在 ${step}：页面写更新中断，再点不会另起一次`, words.includes('更新中断，请在电脑上续跑。') && p.interrupted === true && again.status === 409, { hit: hit.trim(), 再点: again.body }); }
    else say(`杀在 ${step}`, { hit: hit.trim(), words, startHost: b.dx([`${h.install}/current/runtime/bin/node`, `${h.install}/current/hostop/hostop.mjs`, 'start-host']).stdout.trim() });
    const seen = (await pc2.must({ action: 'poll' })).progress; const t = Date.now(); await pc2.must({ action: 'resume-interrupted' }); const end = await pc2.follow(); await up();
    check(`杀在 ${step}：电脑端看到中断，「续跑」做完`, seen?.interrupted === true && end.status === 'committed' && await version() === v && h.current() === v && await candidate() === null, { 从: from, 到: v, 续跑秒: ((Date.now() - t) / 1000).toFixed(0), hit: hit.trim() });
    const j = JSON.parse(pf('$PF --json pause --host')); pf('$PF resume --host'); check(`杀在 ${step}：续跑后主机接新活`, j.idle === true, j);
  }
  await dataKept('几次中断续跑后');
}
async function busy() {
  b.sh('rm -f /tmp/drill/step-go /tmp/drill/chat-go'); const slug = newTicket(); await until('步骤在跑', () => run(slug).awaiting === 'session');
  await post(`/api/agent/${chat}`, { type: 'prompt', message: 'HOLD 正在跑的这一轮' }); await until('会话在跑', async () => (await history()).includes('HOLD'));
  let v = release(); const from = await version(), pids = stepPid();
  const tab = await web.open(origin, host); await tab.showCard(); let over = false; const seen = tab.follow(() => over); await mark(); await tab.click(); await sleep(26_000); over = true; await seen;
  let p = await progress(); check('有步骤在跑：更新停在「等待空闲」，服务不停', p.status === 'running' && p.events.at(-1).detail === 'host-busy' && await version() === from && tab.texts.at(-1) === '等待空闲…', { 等过几次: p.events.filter((e: any) => e.detail === 'host-busy').length, 浮框: tab.texts.join(' / ') }); await tab.shot(join(raw, '8-等待空闲.png'));
  check('等的时候步骤和会话都没被动', JSON.stringify(stepPid()) === JSON.stringify(pids) && run(slug).awaiting === 'session', { 进程: pids.length });
  const other = (await pc2.must({ action: 'poll' })).progress; // the desktop app sees this operation and may end it
  await pc2.must({ action: 'request', request: 'cancel', target: { id: other.busy.id, attempt: other.busy.attempt }, other: { kind: 'upgrade', client: 'page' } });
  const c = await follow(); await sleep(3000); check('电脑端结束等待中的更新：主机照旧，步骤接着跑', c.end.status === 'rolled-back' && await version() === from && run(slug).awaiting === 'session' && JSON.stringify(stepPid()) === JSON.stringify(pids), { 结果: c.end.status, 同一版还提示: await candidate() }); await tab.close();
  v = release(); const outage = L.watchOutage(origin); await start(); await sleep(12_000); check('再点一次照样先等', (await progress()).events.at(-1).detail === 'host-busy');
  b.sh('touch /tmp/drill/step-go'); const d = await follow(), out = await outage(); await up();
  check('步骤交接、票收尾后更新自己接着做完', d.end.status === 'committed' && await version() === v && ticket(slug).status === 'done', { 票: ticket(slug).status, 页面断开秒: out, ...h.times(d.end.op.id) });
  const said = await history(), row = JSON.stringify((await get('/api/sessions')).body); check('正在跑的会话那一轮被停下，会话和话都在', said.includes('HOLD 正在跑的这一轮') && row.includes(chat), { 有答完的话: said.includes('这一轮做完了') });
  b.sh('touch /tmp/drill/chat-go'); const answers = said.split('收到。').length, r = await post(`/api/agent/${chat}`, { type: 'prompt', message: '接着说' }); check('会话更新后能接着用', r.status === 200 && await until('会话接着答', async () => (await history()).split('收到。').length > answers), r.status);
  // a ticket paused by hand before the update and resumed after it
  b.sh('rm -f /tmp/drill/step-go'); const two = newTicket(); await until('第二张票的步骤在跑', () => run(two).awaiting === 'session'); pf(`$PF pause '${two}'`); await sleep(3000);
  v = release(); const t = Date.now(); await start(); const e = await follow(); await up(); check('票暂停着时更新直接做完，票还在', e.end.status === 'committed' && await version() === v && ticket(two).status !== 'done', { 秒: ((Date.now() - t) / 1000).toFixed(0), 票: ticket(two).status });
  b.sh('touch /tmp/drill/step-go'); pf(`$PF resume '${two}'`); check('更新后恢复这张票，步骤接着做完', await until('第二张票做完', () => ticket(two).status === 'done', 60_000), ticket(two).status);
}
/** The desktop app forces the update past a running step: the step is stopped, and its butler starts it again afterwards. */
async function forced() {
  b.sh('rm -f /tmp/drill/step-go'); const slug = newTicket(); await until('步骤在跑', () => run(slug).awaiting === 'session'); const v = release(); await start(); await until('在等空闲', async () => (await progress())?.events.at(-1)?.detail === 'host-busy');
  const other = (await pc2.must({ action: 'poll' })).progress; await pc2.must({ action: 'request', request: 'force', target: { id: other.busy.id, attempt: other.busy.attempt }, other: { kind: 'upgrade', client: 'page' } });
  const f = await follow(); await up(); b.sh('touch /tmp/drill/step-go'); const ok = await until('强制更新后票做完', () => ticket(slug).status === 'done', 90_000);
  check('电脑端强制继续：更新做完，被停的步骤续开并做完', f.end.status === 'committed' && await version() === v && ok, { 票: ticket(slug).status, ...h.times(f.end.op.id) });
}
function disk() {
  const list = h.releases(), kept = list.filter(x => !x.includes('.dl')).length;
  say('磁盘：releases', list); say('磁盘：快照', b.sh(`cd ${h.state}/aihub/snapshots 2>/dev/null && ls | wc -l && du -sm . || true`)); say('磁盘：安装目录实际占用', b.sh(`du -sm ${h.install}`));
  say('说明', `装过 ${bump - Number(at[2]) + 2} 个版本，磁盘上留着 ${kept} 份`);
}

try {
  const { pc, offer } = await installOld();
  await oldToNew(pc, offer);
  if (route === 'card') {
    await useFakeChannel(); check('换假频道后没有更高版本就不提示', await candidate() === null);
    for (const [part, fn] of Object.entries({ twoDevices, broken, badNetwork, killed, busy, forced })) if (want(part)) { say('———', part); try { await fn(); } catch (e) { check(`${part} 没走完`, false, String((e as Error).stack).slice(0, 700)); } }
    if (want('disk')) disk();
  }
} catch (e) { check('没走完', false, String((e as Error).stack).slice(0, 1200)); }
finally {
  if (checks.some(c => !c.ok)) { try { for (const f of ['station', 'supervisor']) spawnSync('sh', ['-c', `docker exec -u root ${name} tail -c 60000 ${h.H}/logs/${f}.log > "$1"`, 'x', join(raw, f + '.log')]); execFileSync('sh', ['-c', `docker exec -u root ${name} sh -c 'tail -n +1 ${h.H}/ops/*.jsonl; cat /tmp/drill/pi.jsonl' > "$1"`, 'x', join(raw, 'ops.log')]); } catch {} }
  await web.close(); channel.close(); spawnSync('docker', ['rm', '-f', name]); rmSync(work, { recursive: true, force: true });
  const bad = checks.filter(c => !c.ok); say('结束', `${checks.length - bad.length} 项通过，${bad.length} 项不通过`); for (const c of bad) say('  不通过', c.name + ' ' + c.detail.slice(0, 300));
  process.exit(bad.length ? 1 : 0);
}
