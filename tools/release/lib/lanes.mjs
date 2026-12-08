#!/usr/bin/env node
// The lanes step's publisher: this release's official lanes and schedules (the Bundle's workflows/_official.json) into
// the public AIHub's workflow registry, so a host of this release finds in the market exactly the versions its table
// names.
//
//   node lanes.mjs --official OFFICIAL_JSON --workflows DIR --codec WORKFLOWARCHIVE_TS --hub ORIGIN --key-file FILE
//                  --schedules NAME,... [--report OUT_JSON] [--dry-run]
//
// Every lane of the table goes to the market; of its schedules only those --schedules names (the ones that come with
// a lane): the others keep the host running, ship with the host and stay out of the market.
//
// DIR is the frozen source's workflows/ (a lane at <name>/, a schedule at _schedules/<name>/); every regular file under
// a lane's directory is its version, encoded with the snapshot's own codec (pf-core aihub/workflowarchive.ts), and the
// archive must hash to the table's hash: the table and the files come from one commit, so a difference is a broken
// release, never something to publish around.
// Per entry, against the registry's newest version: the same hash → skipped; the hash among older versions → skipped
// (a host installs by hash); the name free → v1 (base 0, its kind); otherwise the next version on base <newest>. A
// rerun therefore publishes only what is still missing.
// Nothing is written while anything blocks, every blocker listed at once: the registry or market missing, the market
// closed (hosts could not install; an admin opens it), the key not an unscoped human admin's, a name deleted, of the
// other kind or another publisher's, a contract that is not positive.
// The key file is read here, sent only as the bearer and never printed; it must not be readable by group or others.
// Exit: 0 published or nothing to do (or a dry run's plan without blockers), 1 blocked or a publish refused, 2 usage.

import { lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const usage = 'usage: node lanes.mjs --official OFFICIAL_JSON --workflows DIR --codec WORKFLOWARCHIVE_TS --hub ORIGIN --key-file FILE --schedules NAME,... [--report OUT_JSON] [--dry-run]';

function parseArgs(argv) {
  const o = { dryRun: false };
  const names = { '--official': 'official', '--workflows': 'workflows', '--codec': 'codec', '--hub': 'hub', '--key-file': 'keyFile', '--report': 'report', '--schedules': 'schedules' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') { o.dryRun = true; continue; }
    const k = names[a];
    if (k === undefined || i + 1 >= argv.length) throw new Error(`${usage}\n(unknown or incomplete argument ${a})`);
    o[k] = argv[++i];
  }
  for (const k of ['official', 'workflows', 'codec', 'hub', 'keyFile', 'schedules']) if (!o[k]) throw new Error(usage);
  o.schedules = o.schedules.split(',');
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(o.hub)) throw new Error(`--hub 要是 http(s)://主机[:端口]：${o.hub}`);
  return o;
}

const hashRe = /^sha256:[0-9a-f]{64}$/;

/** readTable: the official set's lanes, checked field by field (the shape pf-core workflow/official.ts writes). */
export function readTable(file) {
  const t = JSON.parse(readFileSync(file, 'utf8'));
  if (t === null || typeof t !== 'object' || t.version !== 1 || typeof t.release !== 'string' || !Array.isArray(t.lanes)) {
    throw new Error(`${file} 不是官方车道表（version 1）`);
  }
  const seen = new Set();
  for (const l of t.lanes) {
    if (typeof l?.name !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(l.name) || (l.kind !== 'lane' && l.kind !== 'schedule') ||
        typeof l.hash !== 'string' || !hashRe.test(l.hash) || !Number.isSafeInteger(l.contract)) {
      throw new Error(`${file} 里有描述不了的条目：${JSON.stringify(l)}`);
    }
    if (seen.has(l.name)) throw new Error(`${file} 两次列出 ${l.name}：注册表里一个名字只有一种`);
    seen.add(l.name);
  }
  return t;
}

/** laneFiles: every regular file under dir (slash paths); a symlink or anything else is refused. */
function laneFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ path: p, bytes: readFileSync(join(dir, p)) });
      else throw new Error(`${join(dir, p)} 不是普通文件：版本只带车道自己的文件`);
    }
  };
  walk('');
  return out;
}

/** encodeEntries: each table entry's archive from its directory, held to the table's hash and the registry's layout. */
export function encodeEntries(table, workflowsDir, codec) {
  return table.lanes.map((l) => {
    const dir = l.kind === 'lane' ? join(workflowsDir, l.name) : join(workflowsDir, '_schedules', l.name);
    const files = laneFiles(dir);
    const bad = codec.checkWorkflowFiles(files, l.kind);
    if (bad !== null) throw new Error(`${l.kind} ${l.name}（${dir}）不是一个版本：${bad}`);
    const archive = codec.encodeWorkflowArchive(files);
    const hash = codec.workflowArchiveHash(archive);
    if (hash !== l.hash) throw new Error(`${l.kind} ${l.name}：目录 ${dir} 的内容哈希 ${hash} 不是官方表的 ${l.hash}（表与车道目录不是同一提交）`);
    return { ...l, archive };
  });
}

/** readKey: the admin key from its file; group- or world-readable files are refused, the key is never printed. */
function readKey(file) {
  const st = lstatSync(file);
  if (!st.isFile()) throw new Error(`${file} 不是普通文件`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${file} 组或其他用户可读写（权限 ${(st.mode & 0o777).toString(8)}）：chmod 600`);
  const key = readFileSync(file, 'utf8').trim();
  if (key === '' || /\s/.test(key)) throw new Error(`${file} 要只有一行 api key`);
  return key;
}

/** Hub: the few registry calls this step makes; an answer keeps its status, the error envelope's code and reason. */
class Hub {
  constructor(origin, key) {
    this.origin = origin;
    this.key = key;
  }

  async call(method, path, { auth = true, body } = {}) {
    const headers = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${this.key}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(this.origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    let reason = '';
    if (json !== null && json.extra && typeof json.extra === 'object' && typeof json.extra.reason === 'string') reason = json.extra.reason;
    return { status: res.status, json, code: json?.code ?? '', detail: json?.detail ?? text.slice(0, 200), reason };
  }
}

const failText = (r) => `HTTP ${r.status}${r.code ? ` ${r.code}` : ''}${r.reason ? ` ${r.reason}` : ''}：${r.detail}`;

/**
 * plan: what each entry needs on this registry and every reason nothing may be written yet. Reads only: the market's
 * state, the key's identity and each name's workflow.
 */
export async function plan(hub, entries) {
  const blockers = [];
  const market = await hub.call('GET', '/api/v1/market', { auth: false });
  if (market.status === 404 && market.code === '') {
    blockers.push('这台 AIHub 没有工作流注册表（早于 v0.3.1 的库）：先把公开 AIHub 升到本版本再跑 lanes');
  } else if (market.status !== 200 || typeof market.json?.open !== 'boolean') {
    blockers.push(`读不到市场状态：${failText(market)}`);
  } else if (!market.json.open) {
    blockers.push('公开 AIHub 的工作流市场没有打开：新主机装不到官方车道。需要 admin 打开市场（PUT /api/v1/market {"open":true}，或主机设置里的市场开关），再重跑 lanes（已发布的会跳过）');
  }
  const me = await hub.call('GET', '/api/v1/me');
  let myID = '';
  if (me.status !== 200) {
    blockers.push(`admin 密钥不被接受：${failText(me)}`);
  } else {
    myID = me.json.id;
    if (me.json.user_type !== 'human' || me.json.role !== 'admin' || (me.json.project_scope ?? '') !== '') {
      blockers.push(`密钥属于 ${me.json.display_name || myID}（${me.json.user_type}、${me.json.role}${me.json.project_scope ? `、只限项目 ${me.json.project_scope}` : ''}）：lanes 要一个不限项目的 human admin 的密钥`);
    }
  }
  const actions = [];
  for (const e of entries) {
    const a = { name: e.name, kind: e.kind, hash: e.hash, contract: e.contract, action: '', base: 0, version: 0, note: '' };
    actions.push(a);
    if (e.contract <= 0) blockers.push(`${e.kind} ${e.name} 的 contract 是 ${e.contract}：注册表只收正整数`);
    const got = await hub.call('GET', `/api/v1/workflows/${e.name}`);
    if (got.status === 404) {
      Object.assign(a, { action: 'publish', base: 0, version: 1, note: '新名字' });
      continue;
    }
    if (got.status !== 200) {
      blockers.push(`读不到 ${e.name}：${failText(got)}`);
      continue;
    }
    const wf = got.json;
    const latest = wf.latest_version ?? 0;
    const same = (wf.versions ?? []).find((v) => v.content_hash === e.hash);
    if ((wf.kind || 'lane') !== e.kind) {
      blockers.push(`${e.name} 在注册表里是 ${wf.kind || 'lane'}，官方表里是 ${e.kind}：同名不同类，要人工处理`);
    } else if (wf.status === 'deleted') {
      blockers.push(`${e.name} 在注册表里已删除：名字不能复用，要人工处理（改名或另定）`);
    } else if (same !== undefined && same.version === latest) {
      Object.assign(a, { action: 'skip', version: latest, note: `已是最新 v${latest}` });
    } else if (same !== undefined) {
      Object.assign(a, { action: 'skip', version: same.version, note: `已发布为 v${same.version}（最新是 v${latest}）：本版主机按哈希装 v${same.version}` });
    } else if (myID !== '' && wf.publisher_user_id !== myID) {
      blockers.push(`${e.name} 由 ${wf.publisher_name || wf.publisher_user_id} 发布：只有原发布者能加版本，用该账号的 admin 密钥`);
    } else {
      Object.assign(a, { action: 'publish', base: latest, version: latest + 1, note: `--base v${latest}` });
    }
  }
  return { actions, blockers };
}

/** publish: each planned version, in table order; the first refusal stops (a rerun goes on from there). */
export async function publish(hub, entries, actions, release) {
  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const a of actions) {
    if (a.action !== 'publish') continue;
    const e = byName.get(a.name);
    const body = {
      base: a.base, contract: e.contract, content_hash: e.hash, archive: Buffer.from(e.archive).toString('base64'),
      ...(a.base === 0 ? { kind: e.kind } : {}),
      ...(release !== '' ? { built_against: release } : {}),
    };
    const r = await hub.call('POST', `/api/v1/workflows/${a.name}/versions`, { body });
    if (r.status !== 201) {
      a.result = failText(r);
      const hint = r.reason === 'REGISTRY_PUBLISH_ADMIN' ? '（这台 AIHub 只收 admin 的发布）'
        : r.reason === 'WORKFLOW_BASE_STALE' ? '（这期间有别的版本落地：重跑 lanes 会按新的最新版本重新判断）' : '';
      throw new Error(`发布 ${a.kind} ${a.name} v${a.version} 被拒：${a.result}${hint}`);
    }
    a.result = `v${r.json.version}`;
    if (r.json.content_hash !== e.hash) throw new Error(`${a.name} v${r.json.version} 的内容哈希是 ${r.json.content_hash}，不是 ${e.hash}`);
    process.stdout.write(`已发布 ${a.kind} ${a.name} v${r.json.version}（${e.hash}）\n`);
  }
}

function printPlan(actions) {
  for (const a of actions) {
    const what = a.action === 'publish' ? `发布 v${a.version}（${a.note}）` : a.action === 'skip' ? `跳过：${a.note}` : '—';
    process.stdout.write(`  ${a.kind.padEnd(8)} ${a.name.padEnd(24)} ${a.hash.slice(0, 19)}…  ${what}\n`);
  }
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const report = { hub: o.hub, dry_run: o.dryRun, release: '', actions: [], blockers: [], error: '' };
  const done = (rc) => {
    if (o.report) writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n');
    return rc;
  };
  try {
    statSync(o.codec);
    const codec = await import(pathToFileURL(o.codec).href);
    const table = readTable(o.official);
    report.release = table.release;
    const named = new Set(table.lanes.filter((l) => l.kind === 'schedule').map((l) => l.name));
    const missing = o.schedules.filter((n) => !named.has(n));
    if (missing.length > 0) throw new Error(`--schedules 点名的 ${missing.join('、')} 不在官方表的定时任务里`);
    const withHost = table.lanes.filter((l) => l.kind === 'schedule' && !o.schedules.includes(l.name)).map((l) => l.name);
    report.with_host = withHost;
    const entries = encodeEntries({ ...table, lanes: table.lanes.filter((l) => l.kind === 'lane' || o.schedules.includes(l.name)) }, o.workflows, codec);
    const hub = new Hub(o.hub, readKey(o.keyFile));
    process.stdout.write(`官方表：${table.release}，进市场 ${entries.length} 条（车道 ${entries.filter((e) => e.kind === 'lane').length}、定时任务 ${entries.filter((e) => e.kind === 'schedule').length}）→ ${o.hub}\n`);
    if (withHost.length > 0) process.stdout.write(`随主机发布、不进市场的定时任务：${withHost.join('、')}\n`);
    const { actions, blockers } = await plan(hub, entries);
    report.actions = actions;
    report.blockers = blockers;
    printPlan(actions);
    if (blockers.length > 0) {
      process.stdout.write(`不能发布（什么都没写）：\n${blockers.map((b) => `  - ${b}\n`).join('')}`);
      return done(1);
    }
    const n = actions.filter((a) => a.action === 'publish').length;
    if (o.dryRun) {
      process.stdout.write(`dry-run：要发布 ${n} 条，什么都没写\n`);
      return done(0);
    }
    await publish(hub, entries, actions, table.release);
    process.stdout.write(n === 0 ? '注册表已是本版官方表点名的版本，没有要发布的\n' : `完成：发布 ${n} 条，跳过 ${actions.length - n} 条\n`);
    return done(0);
  } catch (e) {
    report.error = e.message;
    process.stderr.write(`lanes：${e.message}\n`);
    return done(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main();
