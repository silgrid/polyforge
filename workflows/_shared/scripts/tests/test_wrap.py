"""wrap.py: the record is checked before anything is written (shape, one
mark per open run note, a follow-up for every follow-up mark); then the
marks of the notes still open, the follow-ups, the summary and the report's
registration, in that order; a second run after an interrupted one marks
nothing twice and stores the same summary, and one on another host that finds
the notes marked registers the same report; a follow-up the daemon refuses is
named, the registration failing is exit 2.

--digest: the wrap's reading as one small record — each stamped section's
header facts and its conclusion, problems and open items (either hand-off
language), the event sections, the open notes in full, this work item's
ledger reports apart from the project's other open items, the review's
non-blocking findings and an earlier wrap — every text cut to a limit and
marked where it was, a step's earlier dispatches cut harder than its latest,
the whole kept near its budget; nothing is written through the daemon."""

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
        "marks": [{"note": "win_1", "as": "handled", "reason": "chose the old flag, said so in the hand-off"},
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
            (record(marks=[{"note": "win_1", "as": "handled"}]), "open note win_2 needs exactly one mark"),
            (record(marks=[{"note": "win_1", "as": "pending"}, {"note": "win_2", "as": "follow-up"}]), "as one of handled, follow-up, dropped"),
            (record(marks=[{"note": "win_1", "as": "handled"}, {"note": "win_2", "as": "follow-up"}], followups=[]),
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
        self.assertEqual(rep["notes"], {"handled": 2, "follow-up": 1, "dropped": 0})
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


def section(title: str, rows: Dict[str, str], parts: Dict[str, str]) -> str:
    out = "\n---\n\n## %s\n\n<!-- stamp -->\n\n| Item | Value |\n|---|---|\n" % title
    out += "".join("| %s | %s |\n" % kv for kv in rows.items())
    out += "\n### Body (written by the step)\n\n"
    out += "".join("### %s\n%s\n\n" % kv for kv in parts.items())
    return out


HANDOFF = (
    "# demo#7 · Hand-off document\n\n## Acceptance (verbatim from the work item)\n\n- AC1 the answer is 42\n\n## Lane step order\n\n1. `build`\n"
    + section("build · round 1 · dispatch 1 · fail", {"Step": "build", "Round": "1", "Dispatch": "1", "Status": "fail",
                                                      "Model": "pi:prov-x/glm-5.3", "Duration": "9m0s"},
              {"Conclusion": "first try " + "a" * 2000, "What was done": "ran things", "Problems and risks found": "none",
               "For downstream, and what is open": "none"})
    + "\n---\n\n## Event · Rewind\n\n- Trigger: review failed\n"
    + section("build · 第 2 轮 · 派发 2 · done", {"步骤": "build", "轮次": "2", "派发": "2", "状态": "done", "模型": "pi:prov-x/glm-5.3"},
              {"结论": "第二次通过", "做了什么": "很多", "发现的问题和风险": "日志里有一处告警", "给下游与未决": "留一个后续：重试预算没有记日志"})
)


class DigestDaemon:
    def __init__(self) -> None:
        self.calls: List[List[str]] = []

    def __call__(self, args: List[str]) -> Tuple[int, bytes, bytes]:
        self.calls.append(args)
        if args[:2] == ["note", "list"]:
            return 0, json.dumps({"notes": [{"id": "win_1", "kind": "risk", "state": "open", "title": "a warning", "body": "seen in the log"},
                                            {"id": "win_2", "kind": "decision", "state": "handled", "title": "t", "body": "b"}]}).encode(), b""
        if args[:3] == ["followup", "list", "--mine"]:
            return 0, json.dumps({"followups": [{"id": "fu_1", "title": "retry budget is not logged", "area": "core", "state": "unclaimed"}]}).encode(), b""
        if args[:2] == ["followup", "list"]:
            items = [{"id": "fu_1", "title": "retry budget is not logged", "area": "core", "body": "long body"}]
            items += [{"id": "fu_%d" % i, "title": "item %d" % i, "area": "ui", "body": "x" * 500} for i in range(2, 200)]
            return 0, json.dumps({"followups": items}).encode(), b""
        return 1, b"", b"unexpected"


class DigestTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cap = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.cap))
        os.makedirs(os.path.join(self.cap, "artifacts", "wrap"))
        with open(os.path.join(self.cap, "artifacts", "handoff.md"), "w", encoding="utf-8") as fh:
            fh.write(HANDOFF)

    def run_digest(self, d: Any) -> Dict[str, Any]:
        self.assertEqual(wrap.main(["--digest", "--capsule", self.cap], d), 0)
        with open(os.path.join(self.cap, wrap.DEFAULT_DIGEST), encoding="utf-8") as fh:
            return dict(json.load(fh))

    def test_the_sections_parts_in_either_language_cut_where_long(self) -> None:
        d = DigestDaemon()
        rec = self.run_digest(d)
        self.assertEqual(rec["schema"], "pf-wrap-digest/1")
        self.assertIn("AC1 the answer is 42", rec["acceptance"]["text"])
        first, event, second = rec["sections"]
        self.assertEqual(first["title"], "build · round 1 · dispatch 1 · fail")
        self.assertEqual(first["header"], {"model": "glm-5.3", "duration": "9m0s"})
        self.assertTrue(first["superseded"], "build's later dispatch supersedes it")
        self.assertTrue(first["body"]["conclusion"]["truncated"])
        self.assertLess(len(first["body"]["conclusion"]["text"]), 1000)
        self.assertNotIn("What was done", json.dumps(first), "only the conclusion, problems and open items")
        self.assertEqual(event["event"]["text"], "- Trigger: review failed")
        self.assertFalse(second["superseded"])
        self.assertEqual(second["body"], {"conclusion": {"text": "第二次通过"}, "problems": {"text": "日志里有一处告警"},
                                          "open": {"text": "留一个后续：重试预算没有记日志"}})
        self.assertFalse([c for c in d.calls if c[:2] not in (["note", "list"], ["followup", "list"])], "reads only")

    def test_notes_ledger_review_and_an_earlier_wrap(self) -> None:
        with open(os.path.join(self.cap, "artifacts", "review.json"), "w", encoding="utf-8") as fh:
            json.dump({"findings": [{"id": 1, "severity": "blocking", "detail": "b"},
                                    {"id": 2, "severity": "non-blocking", "class": "bug", "where": "a.go", "detail": "nit"}]}, fh)
        with open(os.path.join(self.cap, wrap.DEFAULT_WRAP), "w", encoding="utf-8") as fh:
            json.dump(record(), fh)
        rec = self.run_digest(DigestDaemon())
        self.assertEqual(rec["notes"]["open"], [{"id": "win_1", "kind": "risk", "title": "a warning", "body": {"text": "seen in the log"}}])
        self.assertEqual(rec["notes"]["by_state"], {"open": 1, "handled": 1})
        self.assertEqual([f["id"] for f in rec["followups"]["mine"]], ["fu_1"])
        others = rec["followups"]["project_open"]
        self.assertNotIn("fu_1", [f["id"] for f in others], "this work item's own report is listed once")
        self.assertTrue(rec["followups"]["project_open_truncated"])
        self.assertEqual(set(others[0]), {"id", "title", "area"}, "no ledger body")
        self.assertEqual(rec["review_non_blocking"], [{"id": 2, "class": "bug", "where": "a.go", "detail": {"text": "nit"}}])
        self.assertIn("demo#7: did it", rec["earlier_wrap"]["wrap.json"]["text"])
        self.assertLessEqual(len(json.dumps(rec, ensure_ascii=False).encode("utf-8")), wrap.DIGEST_BUDGET)

    def test_a_failed_daemon_read_is_named_and_a_missing_handoff_is_exit_2(self) -> None:
        def down(args: List[str]) -> Tuple[int, bytes, bytes]:
            return 1, b"", b'{"code":"DAEMON-503","detail":"the AIHub did not answer"}'
        rec = self.run_digest(down)
        self.assertEqual(len(rec["unavailable"]), 3)
        self.assertTrue(all("DAEMON-503" in u for u in rec["unavailable"]))
        os.remove(os.path.join(self.cap, "artifacts", "handoff.md"))
        self.assertEqual(wrap.main(["--digest", "--capsule", self.cap], down), 2)


if __name__ == "__main__":
    unittest.main()
