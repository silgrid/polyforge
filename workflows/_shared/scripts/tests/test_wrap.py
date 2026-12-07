"""wrap.py: the record is checked before anything is written (shape, one
mark per open run note, a follow-up for every follow-up mark); then the
marks of the notes still open, the follow-ups, the summary and the report's
registration, in that order; a second run after an interrupted one marks
nothing twice and stores the same summary, and one on another host that finds
the notes marked registers the same report; a follow-up the daemon refuses is
named, the registration failing is exit 2."""

import json
import os
import sys
import tempfile
import unittest
from typing import Any, Dict, List, Tuple

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import wrap  # noqa: E402


class FakeDaemon:
    def __init__(self, notes: List[Dict[str, str]]) -> None:
        self.notes = notes
        self.calls: List[List[str]] = []
        self.ledger: Dict[str, Dict[str, object]] = {}
        self.summary = ""
        self.fail: Dict[str, bytes] = {}

    def __call__(self, args: List[str]) -> Tuple[int, bytes, bytes]:
        self.calls.append(args)
        key = " ".join(args[:2])
        for prefix, err in self.fail.items():
            if " ".join(args).startswith(prefix):
                return 1, b"", err
        if key == "note list":
            return 0, json.dumps({"notes": self.notes}).encode(), b""
        if key == "note mark":
            for n in self.notes:
                if n["id"] == args[2]:
                    n["state"] = args[4].replace("-", "_")
            return 0, b"{}", b""
        if args[:2] == ["followup", "list"]:
            items = [dict(v, sources=[{"work_item_id": "wi_7", "step": "wrap"}]) for v in self.ledger.values()]
            return 0, json.dumps({"followups": items, "total": len(items)}).encode(), b""
        if args[0] == "followup":
            title = args[args.index("--title") + 1]
            item = self.ledger.setdefault(title, {"id": "fu_%d" % (len(self.ledger) + 1), "occurrences": 1})
            return 0, json.dumps({"followup": item, "created": True, "linked": True}).encode(), b""
        if args[0] == "remember":
            with open(args[-1][1:], encoding="utf-8") as fh:
                body = fh.read()
            if self.summary and body != self.summary:
                return 1, b"", b'{"code":"DAEMON-409","detail":"this work item\'s wrap step already stored its summary mem_1; summaries are not edited"}'
            self.summary = body
            return 0, b'{"id":"mem_1"}', b""
        if key == "hub wrap-attrs":
            return 0, b'{"pending":["4.1"]}', b""
        return 1, b"", b"unexpected"


def record(**over: Any) -> Dict[str, Any]:
    r: Dict[str, Any] = {
        "schema": "pf-wrap/1",
        "conclusion": "landed; review passed in round 2",
        "evidence": ["artifacts/review.json"],
        "marks": [{"note": "win_1", "as": "pending", "reason": "a choice to confirm"},
                  {"note": "win_2", "as": "follow-up"}],
        "followups": [{"title": "retry budget is not logged", "area": "core", "note": "win_2"}],
        "summary": {"title": "demo#7: did it", "body": "做了什么\n"},
    }
    r.update(over)
    return r


class WrapTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cap = tempfile.mkdtemp()

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.cap)

    def notes(self) -> List[Dict[str, str]]:
        return [{"id": "win_1", "state": "open"}, {"id": "win_2", "state": "open"}, {"id": "win_3", "state": "handled"}]

    def test_checks_before_any_write(self) -> None:
        for rec, want in [
            (record(schema="x"), "schema is not pf-wrap/1"),
            (record(marks=[{"note": "win_1", "as": "pending"}]), "open note win_2 needs exactly one mark"),
            (record(marks=[{"note": "win_1", "as": "pending"}, {"note": "win_2", "as": "follow-up"}], followups=[]),
             "no follow-up cites it"),
            (record(marks=record()["marks"] + [{"note": "win_9", "as": "dropped"}]), "does not have"),
            (record(summary={"title": "t", "body": "x" * 3000}), "at most 2048"),
        ]:
            d = FakeDaemon(self.notes())
            code, res = wrap.apply(self.cap, rec, d)
            self.assertEqual(code, 1, res)
            self.assertTrue(any(want in h for h in res["hits"]), (want, res["hits"]))
            self.assertFalse([c for c in d.calls if c[:2] != ["note", "list"]], "nothing written")

    def test_applies_in_order_and_a_rerun_writes_the_same(self) -> None:
        d = FakeDaemon(self.notes())
        code, res = wrap.apply(self.cap, record(), d)
        self.assertEqual(code, 0, res)
        order = [c[0] if c[0] != "note" else "note " + c[1] for c in d.calls]
        self.assertEqual(order, ["note list", "note mark", "note mark", "followup", "remember", "followup", "hub"])
        self.assertEqual(d.calls[-1], ["hub", "wrap-attrs", "wrap_report", "@" + wrap.REPORT])
        with open(os.path.join(self.cap, wrap.REPORT), encoding="utf-8") as fh:
            rep = json.load(fh)
        self.assertEqual(rep["followups"], ["fu_1"])
        self.assertEqual(rep["memory"], "mem_1")
        self.assertEqual(rep["notes"], {"handled": 1, "pending": 1, "follow-up": 1, "dropped": 0})
        again = list(d.calls)
        code, res = wrap.apply(self.cap, record(summary={"title": "demo#7: did it", "body": "另一份\n"}), d)
        self.assertEqual(code, 0, res)
        self.assertFalse([c for c in d.calls[len(again):] if c[:2] == ["note", "mark"]], "no note marked twice")
        self.assertEqual(res["memory"], "mem_1", "the stored summary stands")
        self.assertEqual(len(d.ledger), 1)

    def test_a_run_on_another_host_registers_the_same_report(self) -> None:
        d = FakeDaemon(self.notes())
        code, _ = wrap.apply(self.cap, record(), d)
        self.assertEqual(code, 0)
        with open(os.path.join(self.cap, wrap.REPORT), encoding="utf-8") as fh:
            first = json.load(fh)
        # the other host's agent finds every note marked: no marks, no follow-ups of its own
        other = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(other))
        code, res = wrap.apply(other, record(marks=[], followups=[]), d)
        self.assertEqual(code, 0, res)
        with open(os.path.join(other, wrap.REPORT), encoding="utf-8") as fh:
            second = json.load(fh)
        self.assertEqual(second, first)
        self.assertEqual(len(d.ledger), 1)
        d.fail["followup list"] = b'{"code":"DAEMON-503","detail":"followup.list: the AIHub did not answer"}'
        code, res = wrap.apply(other, record(marks=[], followups=[]), d)
        self.assertEqual(code, 0, res)
        self.assertTrue(any("earlier follow-ups are not listed: DAEMON-503" in p for p in res["problems"]), res)

    def test_a_refused_followup_is_named_and_a_refused_registration_is_exit_2(self) -> None:
        d = FakeDaemon(self.notes())
        d.fail["followup"] = b'{"code":"DAEMON-503","detail":"followup: the AIHub did not answer"}'
        code, res = wrap.apply(self.cap, record(), d)
        self.assertEqual(code, 0, res)
        self.assertTrue(any("not reported: DAEMON-503" in p for p in res["problems"]))
        d = FakeDaemon(self.notes())
        d.fail["hub wrap-attrs"] = b'{"code":"DAEMON-403","detail":"wrap-attrs wrap_report is not declared"}'
        code, res = wrap.apply(self.cap, record(), d)
        self.assertEqual(code, 2)
        self.assertIn("DAEMON-403", res["hits"][0])

    def test_main_writes_the_result_file(self) -> None:
        os.makedirs(os.path.join(self.cap, "artifacts", "wrap"))
        with open(os.path.join(self.cap, wrap.DEFAULT_WRAP), "w", encoding="utf-8") as fh:
            json.dump(record(), fh)
        self.assertEqual(wrap.main(["--capsule", self.cap, "--json"], FakeDaemon(self.notes())), 0)
        with open(os.path.join(self.cap, wrap.DEFAULT_OUT), encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["verdict"], "pass")
        os.remove(os.path.join(self.cap, wrap.DEFAULT_WRAP))
        self.assertEqual(wrap.main(["--capsule", self.cap], FakeDaemon(self.notes())), 2)


if __name__ == "__main__":
    unittest.main()
