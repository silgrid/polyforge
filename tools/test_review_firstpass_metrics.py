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
        # done sections only: build 20, 10, 30 · review 6, 2 · verification 7, 9
        self.assertIn('| build | 3 | 20 | 30 | 60 |', out)
        self.assertIn('| review | 2 | 4 | 6 | 8 |', out)
        # wi_a: sections 10+5+5+1+1 input, 1000+500+600 read, 100 write, 50+20+10+1+1 output, one unknown
        # section; prep (analysis tasks) 500 apart. wi_b: 1/2/3/5
        self.assertIn('| p#1 | 22 | 2100 | 100 | 82 | 2304 | 500 | partial: 1 of 6 sections unknown |', out)
        self.assertIn('| wi_b | 1 | 2 | 3 | 5 | 11 | 0 |  |', out)
        self.assertIn('| by model m-b | 10 | 1100 | 0 | 30 | 1140 |', out)

    def test_window_accepts_a_utc_instant(self):
        code, out, err = _run([self.caps, '--metrics', '--since', '2026-12-10T12:00Z'])
        self.assertEqual(code, 0, err)
        self.assertEqual(_row(out, 'first-pass merge rate')[2:4], ['1/1 (100%)', '1'])

    def test_usage_errors(self):
        self.assertEqual(_run(['--metrics'])[0], 2)
        self.assertEqual(_run([self.caps, '--session-run', self.caps])[0], 2)  # --session-run needs --metrics
        self.assertEqual(_run(['--metrics', '--session-run', os.path.join(self.tmp.name, 'none')])[0], 2)
        self.assertEqual(_run([self.caps, '--metrics', '--since', '2026-12-10T12'])[0], 2)


class ToolShape(unittest.TestCase):
    def test_no_top_level_name_is_defined_twice(self):
        # one script: a second def of a name silently replaces the first for every caller
        import ast
        with open(TOOL) as f:
            tree = ast.parse(f.read())
        names = [n.name for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef))]
        self.assertEqual(sorted({n for n in names if names.count(n) > 1}), [])


if __name__ == '__main__':
    unittest.main()
