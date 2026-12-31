import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';

const read = file => readFileSync(file, 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const row = (...fields) => fields.join('\t');
const tableOf = rows => rows.map(r => row(...r)).join('\n') + '\n';

function fixture(t, table) {
  const cwd = tempDir(t);
  const put = (file, text) => {
    const path = join(cwd, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  put('tools/gate/groups.tsv', table);
  const tablePath = join(cwd, 'tools/gate/groups.tsv');
  const shell = (body, env = {}) => execFileSync('bash', ['-euc', `
    source "$GATE/lib/groups.sh"
    source "$GATE/lib/record.sh"
    utc() { echo now; }
    say() { :; }
    gate_isolate() { shift; "$@"; }
    ${body}`], { cwd, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, REPO: cwd, GATE: gateDir,
      GATE_TABLE: tablePath, ...env } });
  return { cwd, put, tablePath, shell };
}

const selectAll = table => table.split('\n').map(l => l.split('\t')).filter(f => f[0] === 'group')
  .map(f => `GATE_SELECTED[${f[1]}]=1`).join('\n');

function runMarkedLanes(t, first, last) {
  const table = tableOf([
    ['group', 'A', 'never', 'always'],
    ['item', 'A', 'first', 'cmd', 'host', first],
    ['group', 'B', 'never', 'always'],
    ['item', 'B', 'first', 'cmd', 'host', 'true'],
    ['item', 'B', 'last', 'cmd', 'host', last],
    ['lane', 'one', 'A.first'],
    ['lane', 'two', 'B'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t);
  shell(`${selectAll(table)}
    gate_group_header() { echo "$BASHPID" > "$GATE_OUT/$1.pid"; }
    gate_run_plan
    gate_merge_results`, { GATE_OUT: out });
  return out;
}

test('the plan marks a lane done after its last member, a killed lane too', t => {
  const out = runMarkedLanes(t, 'kill -9 "$(cat "$GATE_OUT/A.pid")"',
    'timeout 5 sh -c \'until test -f "$GATE_OUT/results/.lane.one"; do sleep 0.05; done\'');
  const codes = read(join(out, 'codes.tsv'));
  assert.match(codes, /^A\.first\t1\t/m);
  assert.match(codes, /^B\.last\t0\t/m);
  assert.equal(read(join(out, 'results/.lane.two')), '');
});

test('a lane is not marked done while its last member still runs', t => {
  const out = runMarkedLanes(t, 'true', 'test ! -e "$GATE_OUT/results/.lane.two"');
  assert.match(read(join(out, 'codes.tsv')), /^B\.last\t0\t/m);
  assert.equal(read(join(out, 'results/.lane.two')), '');
});

test('the late browser workers wait for every lane above their own', () => {
  const lanes = groupsTsv.split('\n').map(line => line.split('\t')).filter(row => row[0] === 'lane');
  const browser = lanes.findIndex(row => row[2].split(' ').includes('G8.verify'));
  assert.ok(browser > 0);
  const expected = lanes.slice(0, browser).map(row => `$GATE_OUT/results/.lane.${row[1]}`);
  const script = read(join(gateDir, 'lib/g8.sh'));
  const paths = /^export CLIENT_BROWSER_LATE_AFTER="(.+)"$/m.exec(script)?.[1];
  assert.deepEqual(paths?.split(':'), expected);
});

test('a lane starts before another lane ends, each lane keeps its member order, and queues finish first', t => {
  const table = tableOf([
    ['group', 'q1', 'never', 'always'],
    ['item', 'q1', 'a', 'cmd', 'host', 'printf "q.start\\n" >> "$GATE_OUT/events"; printf "q.end\\n" >> "$GATE_OUT/events"'],
    ['group', 'g1', 'never', 'always'],
    ['item', 'g1', 'a', 'cmd', 'host', 'printf "g1.start\\n" >> "$GATE_OUT/events"; for i in $(seq 1 100); do grep -q "^g2.start$" "$GATE_OUT/events" 2>/dev/null && break; sleep 0.05; done; grep -q "^g2.start$" "$GATE_OUT/events" || exit 9; printf "g1.end\\n" >> "$GATE_OUT/events"'],
    ['group', 'g2', 'never', 'always'],
    ['item', 'g2', 'a', 'cmd', 'host', 'printf "g2.start\\n" >> "$GATE_OUT/events"; for i in $(seq 1 100); do grep -q "^g1.start$" "$GATE_OUT/events" 2>/dev/null && break; sleep 0.05; done; grep -q "^g1.start$" "$GATE_OUT/events" || exit 9; printf "g2.end\\n" >> "$GATE_OUT/events"'],
    ['queue', 'before', 'q1'],
    ['lane', 'one', 'g1'],
    ['lane', 'two', 'g2'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t);
  shell(`${selectAll(table)}
    gate_plan_validate
    gate_run_plan
    gate_merge_results`, { GATE_OUT: out });
  const events = read(join(out, 'events')).trim().split('\n');
  const at = e => events.indexOf(e);
  for (const e of ['q.start', 'q.end', 'g1.start', 'g1.end', 'g2.start', 'g2.end']) assert.ok(at(e) >= 0, e);
  assert.ok(at('q.end') < at('g1.start') && at('q.end') < at('g2.start'), events.join(','));
  for (const [a, b] of [['g1.start', 'g2.end'], ['g2.start', 'g1.end']]) {
    assert.ok(at(a) < at(b), `lanes did not overlap: ${events.join(',')}`);
  }

  const laneTable = tableOf([
    ['group', 'g1', 'never', 'always'],
    ['item', 'g1', 'a', 'cmd', 'host', 'printf "g1\\n" >> "$GATE_OUT/order"'],
    ['group', 'g2', 'never', 'always'],
    ['item', 'g2', 'a', 'cmd', 'host', 'printf "g2\\n" >> "$GATE_OUT/order"'],
    ['group', 'g3', 'never', 'always'],
    ['item', 'g3', 'a', 'cmd', 'host', 'printf "g3\\n" >> "$GATE_OUT/order"'],
    ['queue', 'before', 'g2'],
    ['lane', 'l', 'g3 g1'],
  ]);
  const f = fixture(t, laneTable);
  const out2 = tempDir(t);
  f.shell(`${selectAll(laneTable)}
    gate_plan_validate
    gate_run_plan`, { GATE_OUT: out2 });
  assert.deepEqual(read(join(out2, 'order')).trim().split('\n'), ['g2', 'g3', 'g1']);
});

test('plan validation passes on the real table and every group and item is named exactly once', () => {
  const real = spawnSync('bash', ['-euc', 'source "$GATE/lib/groups.sh"; gate_plan_validate "$GATE/groups.tsv"'], {
    encoding: 'utf8', env: { ...process.env, GATE: gateDir },
  });
  assert.equal(real.status, 0, real.stderr);

  const rows = groupsTsv.split('\n').map(l => l.split('\t'));
  const groups = rows.filter(f => f[0] === 'group').map(f => f[1]);
  const items = rows.filter(f => f[0] === 'item').map(f => `${f[1]}.${f[2]}`);
  assert.ok(groups.length > 0 && items.length > 0);
  const plan = rows.filter(f => f[0] === 'queue' || f[0] === 'lane')
    .map(f => ({ kind: f[0], name: f[1], members: f[2].trim().split(/\s+/) }));
  const coveredItems = [];
  const coveredGroups = new Map();
  for (const line of plan) {
    for (const m of line.members) {
      if (groups.includes(m)) {
        coveredGroups.set(m, (coveredGroups.get(m) ?? 0) + 1);
        coveredItems.push(...rows.filter(f => f[0] === 'item' && f[1] === m).map(f => `${f[1]}.${f[2]}`));
      } else {
        assert.ok(items.includes(m), `unknown member ${m}`);
        coveredItems.push(m);
        const g = m.split('.')[0];
        coveredGroups.set(g, (coveredGroups.get(g) ?? 0) + 1);
      }
    }
  }
  assert.deepEqual([...coveredItems].sort(), [...items].sort());
  for (const g of groups) assert.ok((coveredGroups.get(g) ?? 0) >= 1, `group ${g} missing`);
  assert.deepEqual(rows.filter(f => f[0] === 'group').map(f => f[1]).filter(g => g === 'G8'), ['G8']);
});

test('plan validation rejects unknown, missing, duplicate and mixed group/item members', t => {
  const valid = tableOf([
    ['group', 'A', 'never', 'always'], ['item', 'A', 'one', 'cmd', 'host', 'true'], ['item', 'A', 'two', 'cmd', 'host', 'true'],
    ['group', 'B', 'never', 'always'], ['item', 'B', 'one', 'cmd', 'host', 'true'],
    ['queue', 'before', 'A'],
    ['lane', 'b', 'B'],
  ]);
  const check = (table, expected) => {
    const x = fixture(t, table);
    const r = spawnSync('bash', ['-euc', 'source "$GATE/lib/groups.sh"; gate_plan_validate'], {
      encoding: 'utf8', env: { ...process.env, GATE: gateDir, GATE_TABLE: x.tablePath },
    });
    if (expected === 0) {
      assert.equal(r.status, 0, r.stderr);
    } else {
      assert.notEqual(r.status, 0, table);
      assert.match(r.stderr, expected);
    }
  };
  check(valid, 0);
  check(valid.replace('lane\tb\tB', 'lane\tb\tB A'), /duplicate/i);
  check(valid.replace('lane\tb\tB', 'lane\tb\tB.foo'), /unknown/i);
  check(valid.replace('lane\tb\tB', 'lane\tb'), /missing/i);
  check(valid.replace('lane\tb\tB', 'lane\tb\tB B.one'), /duplicate/i);
  check(valid.replace('lane\tb\tB', 'lane\tb\tB A.one'), /duplicate/i);
  check(valid.replace('queue\tbefore\tA\n', ''), /missing/i);
  check(tableOf([
    ['group', 'A', 'never', 'always'], ['item', 'A', 'one', 'cmd', 'host', 'true'],
    ['group', 'C', 'never', 'always'],
    ['queue', 'before', 'A'],
    ['lane', 'lanes', 'C'],
  ]), /no items/i);
});

test('a failure in one lane does not stop the others and merging keeps table item and group order', t => {
  const table = tableOf([
    ['group', 'G2', 'never', 'always'],
    ['item', 'G2', 'one', 'cmd', 'host', 'true'],
    ['group', 'G3', 'never', 'always'],
    ['item', 'G3', 'one', 'cmd', 'host', 'true'],
    ['group', 'G5', 'never', 'always'],
    ['item', 'G5', 'one', 'cmd', 'host', 'true'],
    ['group', 'G6', 'never', 'always'],
    ['item', 'G6', 'one', 'cmd', 'host', 'exit 3'],
    ['group', 'G8', 'tree', 'always'],
    ['item', 'G8', 'verify', 'items', 'host', 'printf "v1\\t0\\t$GATE_OUT/x\\trun\\nv2\\t0\\t$GATE_OUT/x\\trun\\n" > "$GATE_ITEMS"'],
    ['item', 'G8', 'typecheck-all', 'cmd', 'host', 'true'],
    ['item', 'G8', 'unit-packages', 'items', 'netns', 'printf "u1\\t0\\t$GATE_OUT/x\\trun\\nu2\\t0\\t$GATE_OUT/x\\trun\\n" > "$GATE_ITEMS"'],
    ['item', 'G8', 'release-selftest', 'cmd', 'host', 'sleep 0.2'],
    ['queue', 'before', 'G2'],
    ['lane', 'g365', 'G3 G6 G5'],
    ['lane', 'g8', 'G8.verify G8.typecheck-all G8.unit-packages'],
    ['lane', 'g8-release', 'G8.release-selftest'],
  ]);
  const { shell } = fixture(t, table);
  const run = body => {
    const out = tempDir(t);
    shell(`${selectAll(table)}
      gate_plan_validate
      ${body}
      gate_merge_results`, { GATE_OUT: out });
    return { out, codes: read(join(out, 'codes.tsv')) };
  };
  const groupLines = body => {
    const out = tempDir(t);
    shell(`${selectAll(table)}
      gate_plan_validate
      for g in $(gate_groups); do GATE_GROUP_FP[$g]=fp; done
      ${body}
      gate_group_lines_write >> "$GATE_OUT/groups.tsv"`, { GATE_OUT: out });
    return read(join(out, 'groups.tsv'));
  };
  const parallel = run('gate_run_plan');
  const serial = run('for g in $(gate_groups); do gate_run_group "$g"; done');
  assert.equal(groupLines('gate_run_plan'), groupLines('for g in $(gate_groups); do gate_run_group "$g"; done'));
  assert.deepEqual(groupLines('gate_run_plan').trim().split('\n').map(l => l.split('\t')[0]),
    ['G2', 'G3', 'G5', 'G6', 'G8']);
  const names = text => text.trim().split('\n').map(l => l.split('\t')[0]);
  const rows = text => text.trim().split('\n').map(l => l.split('\t').slice(0, 2));
  assert.deepEqual(names(parallel.codes), names(serial.codes));
  assert.deepEqual(rows(parallel.codes), rows(serial.codes));
  assert.deepEqual(names(parallel.codes), [
    'G2.one', 'G3.one', 'G5.one', 'G6.one', 'G8.v1', 'G8.v2', 'G8.typecheck-all',
    'G8.u1', 'G8.u2', 'G8.release-selftest',
  ]);
  assert.equal(parallel.codes.trim().split('\n').filter(l => l.startsWith('G6.one\t')).length, 1);
  assert.match(parallel.codes, /^G6\.one\t3\t/m);
  assert.match(parallel.codes, /^G8\.release-selftest\t0\t/m);
  assert.match(parallel.codes, /^G2\.one\t0\t/m);
  const failed = parallel.codes.split('\n').filter(l => l && l.split('\t')[1] !== '0').map(l => l.split('\t')[0]);
  assert.deepEqual(failed, ['G6.one']);
});

test('SIGTERM to the gate process ends lane jobs, their items and grandchildren, never the process group', async t => {
  const table = tableOf([
    ['group', 'q', 'never', 'always'],
    ['item', 'q', 'a', 'cmd', 'host', 'sleep 0.2'],
    ['group', 'a', 'never', 'always'],
    ['item', 'a', 'leaf', 'cmd', 'host', 'echo $$ > "$GATE_OUT/a.pid"; sleep 300 & echo $! > "$GATE_OUT/a-grand.pid"; wait'],
    ['group', 'b', 'never', 'always'],
    ['item', 'b', 'leaf', 'cmd', 'host', 'echo $$ > "$GATE_OUT/b.pid"; sleep 300 & echo $! > "$GATE_OUT/b-grand.pid"; wait'],
    ['queue', 'before', 'q'],
    ['lane', 'a', 'a'],
    ['lane', 'b', 'b'],
  ]);
  const { cwd, tablePath } = fixture(t, table);
  const out = tempDir(t);
  const script = `
    source "$GATE/lib/groups.sh"
    say() { :; }
    gate_isolate() { shift; "$@"; }
    trap 'gate_stop 130' INT
    trap 'gate_stop 143' TERM
    ${selectAll(table)}
    gate_plan_validate
    gate_run_plan
    gate_merge_results`;
  const child = spawn('bash', ['-euc', script], {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined, REPO: cwd, GATE: gateDir, GATE_TABLE: tablePath, GATE_OUT: out },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try { if (predicate()) return; } catch {}
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${label}: ${stderr}`);
  };
  let pids = [];
  try {
    await waitFor(() => {
      const files = ['a.pid', 'a-grand.pid', 'b.pid', 'b-grand.pid'].map(f => join(out, f));
      if (!files.every(f => { try { return read(f).trim() !== ''; } catch { return false; } })) return false;
      pids = files.map(f => Number(read(f).trim()));
      return pids.every(Number.isInteger);
    }, 'lane items and grandchildren');
    child.kill('SIGTERM');
    const code = await new Promise(resolve => child.on('exit', (c, s) => resolve(c ?? s)));
    assert.equal(code, 143);
    for (const pid of pids) {
      await waitFor(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      }, `pid ${pid} to end`);
    }
  } finally {
    for (const pid of pids) if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
});

test('reused groups skip their items and still merge once in table order', t => {
  const table = tableOf([
    ['group', 'A', 'tree', 'always'],
    ['item', 'A', 'one', 'cmd', 'host', 'printf "ran-a\\n" >> "$GATE_OUT/events"'],
    ['group', 'B', 'never', 'always'],
    ['item', 'B', 'one', 'cmd', 'host', 'printf "ran-b\\n" >> "$GATE_OUT/events"'],
    ['item', 'B', 'two', 'cmd', 'host', 'printf "ran-b2\\n" >> "$GATE_OUT/events"'],
    ['queue', 'before', 'A'],
    ['lane', 'b', 'B'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t), records = tempDir(t);
  const rec = join(records, 'old.txt');
  writeFileSync(rec, [
    'commit\t' + '1'.repeat(40), 'recorded\t2026-01-01T00:00:00Z', 'work\t/w', 'release\tno',
    'group\tA\tfpA\trun',
    'item\tA.one\t0\t/old/A.one.log\trun',
  ].join('\n') + '\n');
  shell(`
    ${selectAll(table)}
    gate_plan_validate
    if from=$(gate_reuse_find A fpA 0); then
      GATE_REUSE_FROM[A]=$from
      GATE_GROUP_FP[A]=fpA
      gate_reuse_stage A "$from"
    fi
    gate_run_plan
    gate_merge_results
    for g in $(gate_groups); do [[ -n \${GATE_GROUP_FP[$g]:-} ]] || GATE_GROUP_FP[$g]=fp; done
    gate_group_lines_write >> "$GATE_OUT/groups.tsv"`, { GATE_OUT: out, GATE_RECORDS: records });
  assert.deepEqual(read(join(out, 'events')).trim().split('\n'), ['ran-b', 'ran-b2']);
  const codes = read(join(out, 'codes.tsv')).trim().split('\n');
  assert.deepEqual(codes.map(l => l.split('\t')[0]), ['A.one', 'B.one', 'B.two']);
  assert.ok(codes[0].endsWith(`\t${rec}`));
  assert.deepEqual(read(join(out, 'groups.tsv')).trim().split('\n').map(l => l.split('\t').slice(0, 2)), [['A', 'fpA'], ['B', 'fp']]);
});

test('a partial selection runs only selected groups and keeps their items in table order', t => {
  const table = tableOf([
    ['group', 'prep', 'never', 'always'],
    ['item', 'prep', 'a', 'cmd', 'host', 'printf "prep\\n" >> "$GATE_OUT/events"'],
    ['group', 'A', 'never', 'always'],
    ['item', 'A', 'one', 'cmd', 'host', 'printf "A\\n" >> "$GATE_OUT/events"'],
    ['group', 'B', 'never', 'always'],
    ['item', 'B', 'one', 'cmd', 'host', 'printf "B\\n" >> "$GATE_OUT/events"'],
    ['queue', 'before', 'prep A'],
    ['lane', 'b', 'B'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t);
  shell(`
    GATE_SELECTED[prep]=1
    GATE_SELECTED[A]=1
    gate_plan_validate
    gate_run_plan
    gate_merge_results`, { GATE_OUT: out });
  assert.deepEqual(read(join(out, 'events')).trim().split('\n'), ['prep', 'A']);
  assert.deepEqual(read(join(out, 'codes.tsv')).trim().split('\n').map(l => l.split('\t')[0]), ['prep.a', 'A.one']);
});

test('reusing a group with items rows merges the whole record group in record order', t => {
  const table = tableOf([
    ['group', 'G8', 'tree', 'always'],
    ['item', 'G8', 'verify', 'items', 'host', 'true'],
    ['item', 'G8', 'typecheck-all', 'cmd', 'host', 'true'],
    ['group', 'B', 'never', 'always'],
    ['item', 'B', 'one', 'cmd', 'host', 'printf "ran-b\\n" >> "$GATE_OUT/events"'],
    ['queue', 'before', 'G8'],
    ['lane', 'b', 'B'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t), records = tempDir(t);
  const rec = join(records, 'old.txt');
  writeFileSync(rec, [
    'commit\t' + '1'.repeat(40), 'recorded\t2026-01-01T00:00:00Z', 'work\t/w', 'release\tno',
    'group\tG8\tfpG8\trun',
    'item\tG8.snapshot\t0\t/old/snapshot.log\trun',
    'item\tG8.verify.child\t0\t/old/verify.log\trun',
    'item\tG8.typecheck-all\t0\t/old/typecheck.log\trun',
    'item\tG8.unit-ui\t0\t/old/unit.log\trun\tpkgfp-ui',
  ].join('\n') + '\n');
  shell(`
    ${selectAll(table)}
    gate_plan_validate
    if from=$(gate_reuse_find G8 fpG8 0); then
      GATE_REUSE_FROM[G8]=$from
      GATE_GROUP_FP[G8]=fpG8
      gate_reuse_stage G8 "$from"
    fi
    GATE_GROUP_FP[B]=fpB
    gate_run_plan
    gate_merge_results
    gate_group_lines_write >> "$GATE_OUT/groups.tsv"`, { GATE_OUT: out, GATE_RECORDS: records });
  const codes = read(join(out, 'codes.tsv')).trim().split('\n').map(l => l.split('\t'));
  assert.deepEqual(codes.map(r => r[0]), ['G8.snapshot', 'G8.verify.child', 'G8.typecheck-all', 'G8.unit-ui', 'B.one']);
  assert.deepEqual(codes.slice(0, 4).map(r => [r[1], r[2], r[3]]), [
    ['0', '/old/snapshot.log', rec], ['0', '/old/verify.log', rec],
    ['0', '/old/typecheck.log', rec], ['0', '/old/unit.log', rec],
  ]);
  assert.deepEqual(codes[3], ['G8.unit-ui', '0', '/old/unit.log', rec, 'pkgfp-ui']);
  assert.deepEqual(read(join(out, 'events')).trim().split('\n'), ['ran-b']);
  assert.deepEqual(read(join(out, 'groups.tsv')).trim().split('\n').map(l => l.split('\t').slice(0, 2)), [['G8', 'fpG8'], ['B', 'fpB']]);
});

test('a killed lane runner records every missing selected item as failed while other lanes finish', t => {
  const table = tableOf([
    ['group', 'Q', 'never', 'always'],
    ['item', 'Q', 'one', 'cmd', 'host', 'sleep 0.2; kill -9 "$(cat "$GATE_OUT/q.pid")"; sleep 0.1'],
    ['item', 'Q', 'two', 'cmd', 'host', 'true'],
    ['paths', 'Q.one', '*'],
    ['paths', 'Q.two', '*'],
    ['group', 'R', 'never', 'always'],
    ['item', 'R', 'one', 'cmd', 'host', 'sleep 0.4; printf "r\\n" >> "$GATE_OUT/events"'],
    ['queue', 'before', 'Q'],
    ['lane', 'r', 'R'],
  ]);
  const { shell } = fixture(t, table);
  const out = tempDir(t);
  shell(`
    ${selectAll(table)}
    gate_plan_validate
    gate_run_lane Q & echo $! > "$GATE_OUT/q.pid"
    q=$!
    gate_run_lane R & r=$!
    wait "$q" || true
    wait "$r" || true
    gate_merge_results`, { GATE_OUT: out });
  const codes = read(join(out, 'codes.tsv')).trim().split('\n').map(l => l.split('\t'));
  assert.deepEqual(codes.map(r => r[0]), ['Q.one', 'Q.two', 'R.one']);
  assert.deepEqual(codes.map(r => r[1]), ['1', '1', '0']);
  assert.match(codes[0][2], /Q\.one\.log$/);
  assert.match(codes[1][2], /Q\.two\.log$/);
  assert.deepEqual(read(join(out, 'events')).trim(), 'r');
});

test('SIGTERM during prep stops the item and its grandchild and exits 143 promptly', async t => {
  const table = tableOf([
    ['group', 'prep', 'never', 'always'],
    ['item', 'prep', 'a', 'cmd', 'host', 'echo $$ > "$GATE_OUT/item.pid"; sleep 300 & echo $! > "$GATE_OUT/grand.pid"; wait'],
    ['queue', 'before', 'prep'],
  ]);
  const { cwd, tablePath } = fixture(t, table);
  const out = tempDir(t);
  const script = `
    source "$GATE/lib/groups.sh"
    say() { :; }
    gate_isolate() { shift; "$@"; }
    trap 'gate_stop 130' INT
    trap 'gate_stop 143' TERM
    ${selectAll(table)}
    gate_plan_validate
    gate_run_job gate_run_group prep`;
  const child = spawn('bash', ['-euc', script], {
    cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined, REPO: cwd, GATE: gateDir, GATE_TABLE: tablePath, GATE_OUT: out },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try { if (predicate()) return; } catch {}
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const files = ['item.pid', 'grand.pid'].map(f => join(out, f));
  let pids = [];
  try {
    await waitFor(() => files.every(f => { try { return read(f).trim() !== ''; } catch { return false; } }), 'prep pids');
    pids = files.map(f => Number(read(f).trim()));
    const started = Date.now();
    child.kill('SIGTERM');
    const code = await new Promise(resolve => child.on('exit', (c, s) => resolve(c ?? s)));
    assert.equal(code, 143);
    assert.ok(Date.now() - started < 5000, 'gate did not stop promptly');
    for (const pid of pids) {
      await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, `pid ${pid} to end`);
    }
  } finally {
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
});
