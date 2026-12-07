"""Unit tests for review-firstpass --metrics: the development-process metrics.

Two sources, each read on its own caliber: the capsules (and the analysis
task reports) a host keeps for the lanes it ran, and a session run's
ledgers (agents.tsv, the gate logs' summary lines, pending-owner.md and the
sub-agents' transcripts). Expected values are hand-derived from the fixtures
below, never read out of the tool.

Run from the repository root:
  python3 -m unittest discover -s tools -p 'test_review_firstpass*.py'
"""

import contextlib
import csv
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import unittest

TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'review-firstpass')
_loader = importlib.machinery.SourceFileLoader('review_firstpass_metrics', TOOL)
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
rf = importlib.util.module_from_spec(_spec)
_loader.exec_module(rf)


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)


def _run(argv):
    out = io.StringIO()
    err = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = rf.main(argv)
        except SystemExit as e:  # argparse's own usage error
            code = e.code
    return code, out.getvalue(), err.getvalue()


def _row(text, label):
    """the cells of the metrics table row whose metric cell is label."""
    for line in text.split('\n'):
        cells = [c.strip() for c in line.strip().strip('|').split('|')]
        if len(cells) >= 2 and cells[1] == label:
            return cells
    raise AssertionError(f'no row {label!r} in:\n{text}')


# ---------------------------------------------------------------- session run

AGENTS = (
    'agent\tlane\tticket\tkind\tdispatched_utc\tbase\tstatus\n'
    'a1\tALPHA\t#10\tdev\t2026-12-06T09:00Z\tb\tmerged x\n'
    'a2\tREVIEW-ALPHA\t#10\treview\t2026-12-06T10:00Z\tb\tdone(修后合入,4)\n'
    'a3\tBETA\t#11\tplan→dev\t2026-12-06T09:30Z\tb\tmerged y\n'
    'a4\tREVIEW-BETA\t#11\treview\t2026-12-06T11:00Z\tb\tdone(可合入,0)\n'
    'a5\tREVIEW-ALPHA2\t#10\treview\t2026-12-06T12:00Z\tb\tdone(复审可合入,0)\n'
    'a6\tREVIEW-GAMMA\t#12\treview\t2026-12-06T12:30Z\tb\tdone\n'
    'a7\tLATE\t#13\tdev\t2026-12-08T00:00Z\tb\tmerged z\n'
    'a8\tODD\t#14\tdev\t时间不详\tb\tmerged w\n'
)

PENDING = (
    '# 待 owner 回答\n\n'
    '| # | 问题 | 背景 / 会话建议 | 状态 |\n'
    '|---|---|---|---|\n'
    '| Q1 | #10 的取舍 | 背景提到 #11 | 已答：按建议 |\n'
    '| Q2 | 方案素材 | 见 #11 的方案 | 挪到下一版 |\n'
    '| Q3 | 推送前提 | 无 | 已答：已登录 |\n'
)


def _assistant(ts, mid, inp, read, write, out):
    return json.dumps({'type': 'assistant', 'timestamp': ts, 'message': {
        'id': mid, 'content': 'not read', 'usage': {
            'input_tokens': inp, 'cache_read_input_tokens': read,
            'cache_creation_input_tokens': write, 'output_tokens': out}}})


def session_fixture(root):
    run = os.path.join(root, 'run')
    _write(os.path.join(run, 'agents.tsv'), AGENTS)
    _write(os.path.join(run, 'pending-owner.md'), PENDING)
    logs = os.path.join(run, 'gates', 'logs')
    _write(os.path.join(logs, '20261206T100000Z-Q-merge-ALPHA', 'summary.txt'), 'Q rc=0 | 13 s\n')
    _write(os.path.join(logs, '20261206T110000Z-G1-batch1', 'summary.txt'), 'G1 rc=0 | goldens\n')
    _write(os.path.join(logs, '20261206T110000Z-G2-batch1', 'summary.txt'), 'G2 rc=1 | g2-dev 1\n')
    _write(os.path.join(logs, '20261206T180000Z-G8rel-F', 'summary.txt'),
           'G8 rc=1 | release mode: precheck --gates 1 (checks 1 FAIL)\n')
    _write(os.path.join(logs, '20261206T190000Z-G3-x', 'summary.txt'),
           'G3 rc=0 | 复用自 abc（2026-12-06T18:00Z，指纹 f）| 那次：…\n')
    os.makedirs(os.path.join(logs, '20261206T200000Z-G2-y'))
    tr = os.path.join(root, 'transcripts', 'sess', 'subagents')
    _write(os.path.join(tr, 'agent-a1.jsonl'), '\n'.join([
        json.dumps({'type': 'user', 'timestamp': '2026-12-06T09:00:00.000Z', 'message': {'content': 'x'}}),
        _assistant('2026-12-06T09:01:00.000Z', 'm1', 10, 100, 5, 7),
        _assistant('2026-12-06T09:01:01.000Z', 'm1', 10, 100, 5, 7),
        _assistant('2026-12-06T09:30:00.000Z', 'm2', 1, 200, 0, 3),
    ]) + '\n')
    _write(os.path.join(tr, 'agent-a2.jsonl'), '\n'.join([
        _assistant('2026-12-06T10:00:00.000Z', 'm3', 2, 0, 20, 2),
        _assistant('2026-12-06T10:10:00.000Z', 'm4', 0, 50, 0, 1),
    ]) + '\n')
    _write(os.path.join(tr, 'agent-a4.jsonl'), _assistant('2026-12-06T11:00:00.000Z', 'm5', 4, 0, 0, 6) + '\n')
    return run, os.path.join(root, 'transcripts')


class SessionRunMetrics(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.run_dir, self.tr = session_fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def metrics(self, *extra):
        code, out, err = _run(['--metrics', '--session-run', self.run_dir, '--transcripts', self.tr,
                               '--freeze-at', '2026-12-06T17:00Z', *extra])
        self.assertEqual(code, 0, err)
        return out

    def test_review_rows_first_pass_fixup_and_rework(self):
        out = self.metrics()
        # first-round reviews: a2 修后合入 (fixup), a4 可合入 (merge), a6 bare done (unknown); a5 is a re-review
        self.assertEqual(_row(out, 'first-pass merge rate')[2:5], ['1/2 (50%)', '2', '1'])
        self.assertEqual(_row(out, 'fix-up rate')[2:5], ['1/2 (50%); blocking median 4', '2', '1'])
        # re-reviews per reviewed ticket: ticket 10 has one, tickets 11 and 12 none
        self.assertEqual(_row(out, 'rework rounds')[2:4], ['0: 2, 1: 1', '3'])

    def test_questions_and_rows_without_a_session_record(self):
        out = self.metrics()
        # Q1 → ticket 10 (its question cell), Q2 → ticket 11 (the first reference in the row), Q3 → no ticket
        self.assertEqual(_row(out, 'prep questions per ticket')[2:4],
                         ['3 (answered 2); #10 1, #11 1, (no ticket) 1', '3'])
        for label in ('parked rate', 'owner answer wait', 'ready->claim wait', 'notes pending'):
            self.assertTrue(_row(out, label)[2].startswith('n/a'), label)

    def test_a_pending_owner_file_without_questions(self):
        _write(os.path.join(self.run_dir, 'pending-owner.md'), '# 待 owner 回答\n\n| # | 问题 | 背景 | 状态 |\n|---|---|---|---|\n')
        self.assertEqual(_row(self.metrics(), 'prep questions per ticket')[2:4], ['0', '0'])

    def test_gate_red_rates_and_reds_found_in_the_freeze(self):
        out = self.metrics()
        # L1: Q 0/1; L2: G1 green, G2 red (the reused G3 and the summary-less G2 run apart); freeze: the release-mode G8
        self.assertEqual(_row(out, 'L1 red rate')[2:4], ['0/1 (0%)', '1'])
        self.assertEqual(_row(out, 'L2 red rate')[2:5], ['1/2 (50%); reused 1, incomplete 1', '2', '1'])
        self.assertTrue(_row(out, 'L3 red rate')[2].startswith('n/a'))
        self.assertEqual(_row(out, 'freeze-check red rate')[2:4], ['1/1 (100%)', '1'])
        self.assertEqual(_row(out, 'reds found after the freeze')[2:4], ['1 (G8rel 1)', '1'])

    def test_tokens_dedup_by_message_id_and_name_the_missing_transcripts(self):
        out = self.metrics()
        # ticket 10: a1 (m1 once + m2) + a2 (m3 + m4); a5 has no transcript → the ticket is partial, never a whole figure
        # input 10+1+2+0=13, cache read 100+200+0+50=350, cache write 5+0+20+0=25, output 7+3+2+1=13
        self.assertIn('| #10 | 13 | 350 | 25 | 13 | 401 | partial: 1 of 3 agents without a transcript (a5) |', out)
        self.assertIn('| #11 | 4 | 0 | 0 | 6 | 10 | partial: 1 of 2 agents without a transcript (a3) |', out)
        self.assertIn('| #12 | - | - | - | - | - | unknown: no transcript (a6) |', out)
        self.assertEqual(_row(out, 'tokens per ticket')[2:5], ['known sums over 5 tickets (2 partial): input 17, cache read 350, cache write 25, output 19, total 411', '5', '3'])

    def test_phase_durations_from_transcript_spans(self):
        out = self.metrics()
        # a1 09:00:00 → 09:30:00 (dev), a2 10:00 → 10:10 (review), a4 a single record → 0 min (review)
        self.assertIn('| dev | 1 | 30 | 30 | 30 |', out)
        self.assertIn('| review | 2 | 5 | 10 | 10 |', out)

    def test_window_filters_by_dispatch_time_and_lists_unknown_times(self):
        out = self.metrics('--since', '2026-12-06T09:15Z', '--until', '2026-12-06T23:59Z')
        # a1 (09:00) before the window, a7 after it, a8's time unknown: excluded and named
        self.assertIn('agents in window 5 of 8 (dispatch time unknown, excluded: a8)', out)
        self.assertEqual(_row(out, 'rework rounds')[2:4], ['0: 2, 1: 1', '3'])

    def test_csv_writes_one_row_per_ticket(self):
        path = os.path.join(self.tmp.name, 'out.csv')
        self.metrics('--csv', path)
        with open(path + '.metrics.csv') as f:
            rows = {r['ticket']: r for r in csv.DictReader(f)}
        self.assertEqual(rows['#10']['first_review'], 'fixup')
        self.assertEqual(rows['#10']['rework_rounds'], '1')
        self.assertEqual(rows['#10']['tokens_total'], '401')
        self.assertEqual(rows['#11']['first_review'], 'merge')
        self.assertFalse(os.path.exists(path))  # no capsules: no per-run CSV


# ---------------------------------------------------------------- capsules

def _section(step, rnd, status, dur, usage, model='m-a'):
    return (f'---\n\n## {step} · 第 {rnd} 轮 · 派发 {rnd} · {status}\n\n| 项 | 值 |\n|---|---|\n'
            f'| 步骤 | {step} |\n| 轮次 | {rnd} |\n| 派发 | {rnd} |\n| 开始 | 2026-12-10T00:00:00Z |\n'
            f'| 结束 | 2026-12-10T00:10:00Z |\n| 耗时 | {dur} |\n| 模型 | {model} |\n| 状态 | {status} |\n'
            f'| Token 用量 | {usage} |\n| 子 agent 用量 | 不包含 |\n\n### 正文（step 撰写）\n\nx\n')


def _usage(i, r, w, o):
    return f'输入 {i}，缓存读 {r}，缓存写 {w}，输出 {o}，上下文峰值 {i + r + w}'


REWIND = ('---\n\n## 事件 · 回退\n\n- 触发：`review` 第 1 轮交接 `fail`（调用台账 call 3）\n'
          '- 要重做的步骤（按顺序）：`build`、`review`\n- 回退次数：1/3\n')


def capsule_fixture(root):
    caps = os.path.join(root, 'caps')
    a = os.path.join(caps, 'cap-a')
    _write(os.path.join(a, 'capsule.json'), json.dumps({'work_item_id': 'wi_a', 'bundle_name': 'develop',
                                                        'created_at': '2026-12-10T00:00:00Z'}))
    _write(os.path.join(a, 'runtime-state', 'work-item.json'), json.dumps({'id': 'wi_a', 'slug': 'p#1'}))
    _write(os.path.join(a, 'artifacts', 'handoff.md'), '# 交接\n\n' + ''.join([
        _section('build', 1, 'done', '20m0s', _usage(10, 1000, 100, 50)),
        _section('review', 1, 'fail', '4m0s', _usage(5, 500, 0, 20), model='m-b'),
        REWIND,
        _section('build', 2, 'done', '10m0s', '未知'),
        _section('review', 2, 'done', '6m0s', _usage(5, 600, 0, 10), model='m-b'),
        _section('verification', 1, 'fail', '8m0s', _usage(1, 0, 0, 1)),
        _section('verification', 2, 'done', '7m0s', _usage(1, 0, 0, 1)),
    ]))
    b = os.path.join(caps, 'cap-b')
    _write(os.path.join(b, 'capsule.json'), json.dumps({'work_item_id': 'wi_b', 'bundle_name': 'develop',
                                                        'created_at': '2026-12-11T00:00:00Z'}))
    _write(os.path.join(b, 'artifacts', 'handoff.md'), '# 交接\n\n' + ''.join([
        _section('build', 1, 'done', '30m0s', _usage(1, 2, 3, 4)),
        _section('review', 1, 'done', '2m0s', _usage(0, 0, 0, 1)),
        _section('verification', 1, 'done', '9m0s', _usage(0, 0, 0, 0)),
    ]))
    tasks = os.path.join(root, 'task-reports')
    _write(os.path.join(tasks, 'task_0000000000000001.json'), json.dumps(
        {'id': 'task_0000000000000001', 'spec': {'project': 'p', 'analysis_of': 'wi_a'}, 'tokens_consumed': 500}))
    _write(os.path.join(tasks, 'task_0000000000000002.json'), json.dumps(
        {'id': 'task_0000000000000002', 'spec': {'project': 'p'}, 'tokens_consumed': 900}))
    return caps, tasks


class CapsuleMetrics(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.caps, self.tasks = capsule_fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_the_report_without_metrics_is_unchanged(self):
        code, plain, _ = _run([self.caps])
        self.assertEqual(code, 0)
        code, both, _ = _run([self.caps, '--metrics'])
        self.assertEqual(code, 0)
        self.assertTrue(both.startswith(plain), both)
        self.assertNotIn('process metrics', plain)

    def test_capsule_rows(self):
        code, out, err = _run([self.caps, '--metrics', '--task-reports', self.tasks])
        self.assertEqual(code, 0, err)
        # wi_a's first review failed, wi_b's passed
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['1/2 (50%)', '2'])
        self.assertEqual(_row(out, 'rework rounds')[2:4], ['0: 1, 1: 1', '2'])
        # the first verification round of wi_a failed
        self.assertEqual(_row(out, 'L1 red rate')[2:4], ['1/2 (50%)', '2'])
        self.assertEqual(_row(out, 'fix-up rate')[2:4], ['0/2 (0%)', '2'])
        # done sections only: build 20, 10, 30 · review 6, 2 · verification 7, 9
        self.assertIn('| build | 3 | 20 | 30 | 60 |', out)
        self.assertIn('| review | 2 | 4 | 6 | 8 |', out)
        # wi_a: sections 10+5+5+1+1 input, 1000+500+600 read, 100 write, 50+20+10+1+1 output, one unknown
        # section; prep (analysis tasks) 500 apart. wi_b: 1/2/3/5
        self.assertIn('| p#1 | 22 | 2100 | 100 | 82 | 2304 | 500 | partial: 1 of 6 sections unknown |', out)
        self.assertIn('| wi_b | 1 | 2 | 3 | 5 | 11 | 0 |  |', out)
        self.assertIn('| by model m-b | 10 | 1100 | 0 | 30 | 1140 |', out)

    def test_a_release_lane_run_is_a_freeze_check(self):
        caps = os.path.join(self.tmp.name, 'rel-caps')
        for name, statuses in (('r1', ('fail', 'done')), ('r2', ('done',))):
            c = os.path.join(caps, name)
            _write(os.path.join(c, 'capsule.json'), json.dumps({'work_item_id': 'wi_' + name, 'bundle_name': 'release',
                                                                'created_at': '2026-12-10T00:00:00Z'}))
            _write(os.path.join(c, 'artifacts', 'handoff.md'), '# 交接\n\n' + ''.join(
                _section('release', i + 1, st, '5m0s', _usage(0, 0, 0, 1)) for i, st in enumerate(statuses)))
        code, out, err = _run([caps, '--metrics'])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'freeze-check red rate')[2:4], ['1/2 (50%)', '2'])

    def test_window_accepts_a_utc_instant(self):
        code, out, err = _run([self.caps, '--metrics', '--since', '2026-12-10T12:00Z'])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['1/1 (100%)', '1'])

    def test_usage_errors(self):
        self.assertEqual(_run(['--metrics'])[0], 2)
        self.assertEqual(_run([self.caps, '--session-run', self.caps])[0], 2)  # --session-run needs --metrics
        self.assertEqual(_run(['--metrics', '--session-run', os.path.join(self.tmp.name, 'none')])[0], 2)
        self.assertEqual(_run([self.caps, '--metrics', '--since', '2026-12-10T12'])[0], 2)
        self.assertEqual(_run([self.caps, '--metrics', '--notes', os.path.join(self.caps, 'cap-a', 'capsule.json')])[0], 2)
        self.assertEqual(_run(['--metrics', '--summaries', os.path.join(self.tmp.name, 'none')])[0], 2)
        self.assertEqual(_run([self.caps, '--hub', self.caps])[0], 2)  # --hub needs --metrics


# ---------------------------------------------------------------- run summaries

def _summary(wi, slug, cap, written, status, reason='', kind='', review=None, fixup=(0, 0), rewinds=(),
             first_red=None, notes=None, usage=None, unknown=0, steps=()):
    rounds = [{'round': i + 1, 'verdict': v, 'blocking': 0, 'non_blocking': 0, 'classes': {}, 'acceptance': {}}
              for i, v in enumerate(review or [])]
    zero = {'input': 0, 'cache_read': 0, 'cache_write': 0, 'output': 0}
    return {
        'schema': 'pf-run-summary/1', 'written_at': written,
        'work_item': {'id': wi, 'slug': slug, 'project': 'p'},
        'lane': {'source': 'public', 'name': 'develop', 'version': 4, 'hash': '', 'max_rewinds': 2},
        'capsule': {'id': cap, 'machine': 'm-a', 'first_claim_at': '2026-12-10T01:00:00Z',
                    'session_claimed_at': '2026-12-10T01:00:00Z', 'session_ended_at': written},
        'outcome': {'status': status, 'reason': reason, 'reason_kind': kind},
        'steps': [{'step': st, 'round': 1, 'dispatch': 1, 'status': 'done', 'started_at': None, 'ended_at': None,
                   'duration_s': d, 'model': 'm', 'usage': None} for st, d in steps],
        'infra_failures': [],
        'rewinds': [{'gate': 'review', 'to_step': 'build', 'class': c, 'at': None, 'reason': ''} for c in rewinds],
        'review': {'rounds': rounds, 'first_pass': (rounds[0]['verdict'] == 'merge') if rounds else None,
                   'fixup': {'runs': fixup[0], 'done': fixup[1]}},
        'verification': {'rounds': [], 'first_red': first_red},
        'notes': notes,
        'usage': {'known_dispatches': 0 if usage is None else 2, 'unknown_dispatches': unknown,
                  'total': usage or zero, 'by_step': {}, 'by_model': {'m': usage} if usage else {}},
    }


def summaries_fixture(root):
    d = os.path.join(root, 'sums')
    u1 = {'input': 10, 'cache_read': 100, 'cache_write': 1, 'output': 5}
    u2 = {'input': 1, 'cache_read': 2, 'cache_write': 3, 'output': 4}
    _write(os.path.join(d, 's1-parked.json'), json.dumps(_summary(
        'wi_s1', 'd#1', 'c1', '2026-12-10T10:00:00Z', 'parked',
        "the lane's rewind budget is spent: 2 of max_rewinds 2", 'rework_exhausted',
        review=['redo', 'redo'], rewinds=('charged', 'charged'))))
    _write(os.path.join(d, 's1-done.json'), json.dumps(_summary(
        'wi_s1', 'd#1', 'c1', '2026-12-10T12:00:00Z', 'done', review=['redo', 'redo', 'merge'],
        rewinds=('charged', 'charged', 'landing'), first_red=False,
        notes={'total': 3, 'by_kind': {}, 'by_state': {'pending': 1, 'agreed': 1, 'handled': 1}},
        usage=u1, unknown=1, steps=(('build', 600), ('review', 120)))))
    _write(os.path.join(d, 'more.jsonl'), json.dumps(_summary(
        'wi_s2', 'd#2', 'c2', '2026-12-10T12:00:00Z', 'done', review=['merge'], first_red=True,
        usage=u2, steps=(('build', 300),))) + '\n' + json.dumps(_summary(
        'wi_s3', '', 'c3', '2026-12-10T12:00:00Z', 'parked', 'no usable model: every candidate failed',
        'model_unavailable', review=['fixup'], fixup=(1, 1),
        notes={'total': 0, 'by_kind': {}, 'by_state': {}})) + '\n')
    _write(os.path.join(d, 'other.json'), json.dumps({'schema': 'something-else'}))
    return d


class SummaryMetrics(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.sums = summaries_fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def metrics(self, *extra):
        code, out, err = _run(['--metrics', '--summaries', self.sums, *extra])
        self.assertEqual(code, 0, err)
        return out

    def test_rows_read_the_latest_summary_per_capsule_and_every_outcome(self):
        out = self.metrics()
        self.assertIn('== process metrics: run summaries (sums), 3 work items, 4 summaries '
                      '(skipped 1 not pf-run-summary/1)', out)
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['1/3 (33%)', '3'])
        # charged rewinds of the latest summary: s1 2 (the landing one is not rework), s2 0, s3 0
        self.assertEqual(_row(out, 'rework rounds')[2:4], ['0: 2, 2: 1', '3'])
        self.assertEqual(_row(out, 'fix-up rate')[2:4], ['1/3 (33%); fixup runs 1, done 1', '3'])
        # s1 was parked once before it finished: every summary's outcome counts
        self.assertEqual(_row(out, 'parked rate')[2:4], ['2/3 (67%); model_unavailable 1, rework-exhausted 1', '3'])
        self.assertEqual(_row(out, 'L1 red rate')[2:4], ['1/2 (50%)', '2'])
        # ever pending: s1 pending 1 + agreed 1; s2 unreadable notes; s3 none
        self.assertEqual(_row(out, 'notes pending')[2:5], ['2 over 2 tickets; per ticket 0: 1, 2: 1', '2', '1'])
        self.assertEqual(_row(out, 'tokens per ticket')[2:5], [
            'known sums over 3 tickets (1 partial): input 11, cache read 102, cache write 4, output 9, total 126', '3', '1'])
        self.assertIn('| d#1 | develop@4 | 10 | 100 | 1 | 5 | 116 | partial: 1 of 3 dispatches unknown |', out)
        self.assertIn('| wi_s3 | develop@4 | - | - | - | - | - | unknown: no stamped usage |', out)
        self.assertIn('| build | 2 | 7.5 | 10 | 15 |', out)
        for label in ('prep questions per ticket', 'owner answer wait', 'ready->claim wait', 'L2 red rate'):
            self.assertTrue(_row(out, label)[2].startswith('n/a'), label)

    def test_the_conformance_example_reads(self):
        # the shape's own example: the reader and the schema agree on every field it uses
        ex = os.path.join(os.path.dirname(TOOL), '..', 'conformance', 'tables', 'run-summary.example.json')
        d = os.path.join(self.tmp.name, 'ex')
        with open(ex) as f:
            _write(os.path.join(d, 'example.json'), f.read())
        code, out, err = _run(['--metrics', '--summaries', d])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['0/1 (0%)', '1'])
        self.assertEqual(_row(out, 'rework rounds')[2:4], ['1: 1', '1'])
        self.assertEqual(_row(out, 'fix-up rate')[2:4], ['0/1 (0%); fixup runs 1, done 1', '1'])
        self.assertEqual(_row(out, 'parked rate')[2:4], ['0/1 (0%)', '1'])
        self.assertEqual(_row(out, 'L1 red rate')[2:4], ['0/1 (0%)', '1'])
        self.assertEqual(_row(out, 'notes pending')[2:4], ['2 over 1 tickets; per ticket 2: 1', '1'])
        self.assertIn('partial: 1 of 9 dispatches unknown', out)

    def test_hub_pages_the_release_lanes_freeze_check_and_park_kinds(self):
        rel = lambda wi, statuses: dict(_summary(wi, '', 'c-' + wi, '2026-12-10T12:00:00Z', 'done'), steps=[
            {'step': 'release', 'round': i + 1, 'dispatch': i + 1, 'status': st, 'started_at': None, 'ended_at': None,
             'duration_s': 60, 'model': 'm', 'usage': None} for i, st in enumerate(statuses)],
            lane={'source': 'builtin', 'name': 'release', 'version': None, 'hash': 'h', 'max_rewinds': 0})
        q = _summary('wi_q', '', 'c-q', '2026-12-10T12:00:00Z', 'parked', 'parked:question: which layout?', 'parked')
        page = {'items': [{'id': 'rs1', 'work_item_id': 'wi_r1', 'summary': rel('wi_r1', ['fail', 'done'])},
                          {'id': 'rs2', 'work_item_id': 'wi_r2', 'summary': rel('wi_r2', ['done'])},
                          {'id': 'rs3', 'work_item_id': 'wi_q', 'summary': q}], 'next_cursor': ''}
        d = os.path.join(self.tmp.name, 'pages')
        _write(os.path.join(d, 'page1.json'), json.dumps(page))
        code, out, err = _run(['--metrics', '--summaries', d])
        self.assertEqual(code, 0, err)
        self.assertIn('== process metrics: run summaries (pages), 3 work items, 3 summaries', out)
        # a release-lane run whose release step handed off fail or blocked once is a red freeze check
        self.assertEqual(_row(out, 'freeze-check red rate')[2:4], ['1/2 (50%)', '2'])
        self.assertEqual(_row(out, 'parked rate')[2:4], ['1/3 (33%); question 1', '3'])

    def test_capsules_a_summary_covers_are_left_out(self):
        caps, _ = capsule_fixture(self.tmp.name)
        _write(os.path.join(self.sums, 'a.json'), json.dumps(_summary('wi_a', 'p#1', 'cap-a', '2026-12-10T12:00:00Z', 'done')))
        code, out, err = _run([caps, '--metrics', '--summaries', self.sums])
        self.assertEqual(code, 0, err)
        self.assertIn('== process metrics: capsules (caps), 1 runs (1 covered by run summaries, left out)', out)
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['1/1 (100%)', '1'])


# ---------------------------------------------------------------- AIHub history

def _ev(i, at, typ, payload=None):
    return {'id': i, 'created_at': at, 'actor': 'u', 'type': typ, 'payload': payload or {}}


def _wi(wi, events):
    return {'id': wi, 'slug': '', 'project': 'p', 'status': 'x', 'created_at': '2026-12-10T00:00:00Z',
            'attrs': {'events': [_ev(i + 1, '2026-12-10T' + at + ':00Z', t, p) for i, (at, t, p) in enumerate(events)]}}


def hub_fixture(root):
    d = os.path.join(root, 'hub')
    sc = lambda a, b: {'from': a, 'to': b}
    _write(os.path.join(d, 'h1.json'), json.dumps(_wi('wi_h1', [
        ('00:00', 'work_item_filed', None), ('00:10', 'status_changed', sc('draft', 'needs_owner')),
        ('01:10', 'status_changed', sc('needs_owner', 'draft')), ('01:20', 'status_changed', sc('draft', 'ready')),
        ('01:50', 'session_claimed', None), ('03:50', 'session_ended', {'status': 'wrapping'}),
        ('04:00', 'session_ended', {'status': 'done'})])))
    _write(os.path.join(d, 'h2.json'), json.dumps(_wi('wi_h2', [
        ('00:00', 'work_item_filed', None), ('00:05', 'status_changed', sc('draft', 'ready')),
        ('00:15', 'session_claimed', None), ('01:15', 'session_ended', {'status': 'parked', 'note': 'no usable model: x'}),
        ('02:15', 'wi_resumed', sc('parked', 'ready')), ('02:45', 'session_claimed', None),
        ('03:45', 'session_ended', {'status': 'wrapping'}), ('03:45', 'session_ended', {'status': 'done'})])))
    _write(os.path.join(d, 'h3.json'), json.dumps(_wi('wi_h3', [
        ('00:00', 'work_item_filed', None), ('00:30', 'status_changed', sc('draft', 'needs_owner'))])))
    notes = {'notes': [
        {'id': 'n1', 'work_item_id': 'wi_h1', 'kind': 'decision', 'state': 'agreed', 'noted_at': '2026-12-10T02:00:00Z',
         'marked_at': '2026-12-10T04:00:00Z', 'resolved_at': '2026-12-10T05:00:00Z'},
        {'id': 'n2', 'work_item_id': 'wi_h1', 'kind': 'question', 'state': 'pending', 'noted_at': '2026-12-10T02:00:00Z',
         'marked_at': '2026-12-10T04:00:00Z'},
        {'id': 'n3', 'work_item_id': 'wi_h2', 'kind': 'notice', 'state': 'handled', 'noted_at': '2026-12-10T01:00:00Z',
         'marked_at': '2026-12-10T03:45:00Z'},
        {'id': 'n4', 'work_item_id': 'wi_h2', 'kind': 'risk', 'state': 'deferred', 'noted_at': '2026-12-10T01:00:00Z',
         'marked_at': '2026-12-10T03:45:00Z', 'resolved_at': '2026-12-10T04:15:00Z'}], 'tickets': []}
    _write(os.path.join(root, 'notes.json'), json.dumps(notes))
    return d, os.path.join(root, 'notes.json')


class HubMetrics(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hub, self.notes = hub_fixture(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_event_replay_rows(self):
        code, out, err = _run(['--metrics', '--hub', self.hub, '--notes', self.notes])
        self.assertEqual(code, 0, err)
        self.assertIn('== process metrics: AIHub history (hub), 3 work items', out)
        self.assertEqual(_row(out, 'parked rate')[2:4], ['1/2 (50%); model_unavailable 1', '2'])
        self.assertEqual(_row(out, 'prep questions per ticket')[2:4], ['2 entries over 3 tickets; per ticket 0: 1, 1: 2', '3'])
        self.assertEqual(_row(out, 'owner answer wait')[2:5], ['median 60 min, p90 60 (1 closed); open 1', '1', '1'])
        # ready intervals that ended in a claim: 30, 10, 30; created to first claim: 110, 15
        self.assertEqual(_row(out, 'ready->claim wait')[2:4],
                         ['median 30 min, p90 30 (3); created->claim median 62.5 min, p90 110 (2)', '3'])
        self.assertIn('| draft | 3 | 20 | 30 | 55 |', out)
        self.assertIn('| ready | 2 | 35 | 40 | 70 |', out)
        self.assertIn('| parked | 1 | 60 | 60 | 60 |', out)
        self.assertIn('| wrapping | 2 | 5 | 10 | 10 |', out)
        # ever pending: n1 (agreed after 60 min), n2 (open), n4 (deferred after 30 min); n3 handled
        self.assertEqual(_row(out, 'notes pending')[2:4], [
            '3 over 2 tickets; resolved median 45 min, p90 60 (2); open 1, oldest marked 2026-12-10T04:00:00Z', '3'])
        for label in ('first-pass merge rate', 'tokens per ticket', 'L1 red rate'):
            self.assertTrue(_row(out, label)[2].startswith('n/a'), label)

    def test_integrate_batches_give_l2_and_the_reds_after_the_freeze(self):
        d = os.path.join(self.tmp.name, 'batches')
        for i, (res, closed) in enumerate([('green', '05:00'), ('red', '06:00'), ('known_red', '07:00'), ('empty', '08:00')]):
            w = _wi(f'wi_i{i}', [])
            w['attrs']['integration_batch'] = {'branch': 'main', 'result': res}
            w['closed_at'] = f'2026-12-10T{closed}:00Z'
            _write(os.path.join(d, f'i{i}.json'), json.dumps(w))
        code, out, err = _run(['--metrics', '--hub', d, '--freeze-at', '2026-12-10T05:30Z'])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'L2 red rate')[2:4], ['1/3 (33%); empty 1, known_red 1', '3'])
        self.assertEqual(_row(out, 'reds found after the freeze')[2:4],
                         ['1 (integrate red 1); freeze 2026-12-10T05:30Z (--freeze-at)', '2'])

    def test_rehearsals_batches_and_the_version_tickets_freeze(self):
        d = os.path.join(self.tmp.name, 'l23')
        batches = [('green', '05:00', None), ('red', '06:00', True), ('red', '06:30', False), ('empty', '07:00', None)]
        for i, (res, closed, new) in enumerate(batches):
            w = _wi(f'wi_b{i}', [])
            w['attrs']['integration_batch'] = {'branch': 'main', 'result': res, 'closed_at': f'2026-12-10T{closed}:00Z'}
            if new is not None:
                w['attrs']['integration_batch']['new_red'] = new
            _write(os.path.join(d, f'b{i}.json'), json.dumps(w))
        for i, (res, closed) in enumerate([('green', '04:00'), ('red', '07:00'), ('error', '07:30'), ('none', '08:00')]):
            w = _wi(f'wi_r{i}', [])
            w['attrs']['rehearsal'] = {'result': res, 'branch': 'main', 'closed_at': f'2026-12-10T{closed}:00Z'}
            _write(os.path.join(d, f'r{i}.json'), json.dumps(w))
        v = _wi('wi_v', [])
        v['attrs']['release'] = {'milestone': 'm1', 'frozen_at': '2026-12-10T05:30:00Z'}
        _write(os.path.join(d, 'v.json'), json.dumps(v))
        code, out, err = _run(['--metrics', '--hub', d])
        self.assertEqual(code, 0, err)
        # judged batches: green, red (new), red (known reds only); empty is not judged
        self.assertEqual(_row(out, 'L2 red rate')[2:4], ['2/3 (67%); empty 1', '3'])
        # judged rehearsals: green, red; error and none apart
        self.assertEqual(_row(out, 'L3 red rate')[2:4], ['1/2 (50%); error 1, none 1', '2'])
        # after the version ticket's freeze: the new-red batch and the red rehearsal; the known-red-only batch is no new red
        self.assertEqual(_row(out, 'reds found after the freeze')[2:4],
                         ['2 (integrate red 1, rehearsal red 1); freeze 2026-12-10T05:30:00Z (version ticket wi_v)', '3'])

    def test_parked_notes_count_by_park_kind(self):
        d = os.path.join(self.tmp.name, 'kinds')
        _write(os.path.join(d, 'q.json'), json.dumps(_wi('wi_q', [
            ('00:00', 'work_item_filed', None), ('00:10', 'session_claimed', None),
            ('00:20', 'session_ended', {'status': 'parked', 'note': 'parked:question: which layout?'})])))
        code, out, err = _run(['--metrics', '--hub', d])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'parked rate')[2:4], ['1/1 (100%); question 1', '1'])

    def test_notes_need_their_file_and_old_history_keeps_created_to_claim(self):
        old = os.path.join(self.tmp.name, 'old')
        _write(os.path.join(old, 'o.json'), json.dumps(_wi('wi_o', [
            ('00:00', 'work_item_filed', None), ('02:00', 'session_claimed', None),
            ('03:00', 'session_ended', {'status': 'blocked', 'note': 'push failed'})])))
        code, out, err = _run(['--metrics', '--hub', old])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'ready->claim wait')[2:4],
                         ['n/a (no status_changed events); created->claim median 120 min, p90 120 (1)', '0'])
        self.assertEqual(_row(out, 'parked rate')[2:4], ['1/1 (100%); other 1', '1'])
        self.assertTrue(_row(out, 'notes pending')[2].startswith('n/a (needs --notes)'))


class ToolShape(unittest.TestCase):
    def test_the_release_lane_names_it_reads_exist(self):
        # the freeze check reads the built-in release lane's publishing step by name
        lane = os.path.join(os.path.dirname(TOOL), '..', 'workflows', rf.RELEASE_LANE, 'workflow.yaml')
        with open(lane) as f:
            text = f.read()
        self.assertIn('\nname: %s\n' % rf.RELEASE_LANE, text)
        self.assertIn('\n  - id: %s\n' % rf.RELEASE_STEP, text)

    def test_no_top_level_name_is_defined_twice(self):
        # one script: a second def of a name silently replaces the first for every caller
        import ast
        with open(TOOL) as f:
            tree = ast.parse(f.read())
        names = [n.name for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef))]
        self.assertEqual(sorted({n for n in names if names.count(n) > 1}), [])


if __name__ == '__main__':
    unittest.main()
