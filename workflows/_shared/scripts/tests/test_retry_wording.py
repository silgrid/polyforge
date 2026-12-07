# carries: workflows/_shared/skills/build.md, workflows/_shared/skills/merge.md, workflows/_shared/skills/review.md, workflows/_shared/skills/sync.md, workflows/_shared/skills/verify.md, workflows/develop/steps/build.md, workflows/integrate/skills/close.md, workflows/integrate/skills/collect.md, workflows/integrate/skills/full-gate.md, workflows/integrate/skills/land.md, workflows/micro/skills/evidence.md, workflows/micro/skills/micro-bounds.md, workflows/_shared/principles.md
"""The not-judged retry the skills prescribe agrees with the waiting
principle every step carries (principles.md 6: waiting is never a call of
its own, and a loop whose only exit is its deadline is a violation; the
step guard blocks one sleep over 3 s). G9 (polyforge#286 dev.30): the
integrate full-gate skill said "wait one minute and run the gate line
again", the guard blocked the `sleep 60`, and the agent fell back to a
loop of 3 s sleeps with no condition — the very loop the principle
forbids. A skill now re-runs a not-judged line at once, with one retry
count everywhere."""

import os
import re
import unittest
from typing import Dict

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))
WORKFLOWS = os.path.join(ROOT, "workflows")

# The one retry count of a not-judged line: run again at once, at most this
# many more times, then the skill's own follow-up (blocked, or disclosed).
RETRY = "again at once, at most twice more"


def lane_texts() -> Dict[str, str]:
    """Every step and skill text of the shipped lanes (the archive aside),
    whitespace-flattened, keyed by its workflows-relative path."""
    out: Dict[str, str] = {}
    for d, dirs, files in os.walk(WORKFLOWS):
        dirs[:] = [x for x in dirs if x != "_archive"]
        for f in files:
            if f.endswith(".md"):
                p = os.path.join(d, f)
                with open(p, encoding="utf-8") as fh:
                    out[os.path.relpath(p, WORKFLOWS)] = " ".join(fh.read().split())
    return out


class RetryWordingTest(unittest.TestCase):
    def test_no_skill_waits_a_minute_before_a_retry(self) -> None:
        wait = re.compile(r"\bwait (one|a) minute\b", re.IGNORECASE)
        hits = sorted(rel for rel, text in lane_texts().items() if wait.search(text))
        self.assertEqual(hits, [], "a timed wait before a retry contradicts principles.md 6 and the step guard")

    def test_every_not_judged_retry_names_the_one_retry_count(self) -> None:
        texts = lane_texts()
        # the twelve retry sites G9's audit found, each re-running at once
        sites = (
            "epic/steps/build.md", "_shared/skills/merge.md", "_shared/skills/review.md",
            "_shared/skills/sync.md", "_shared/skills/verify.md", "develop/steps/build.md",
            "integrate/skills/close.md", "integrate/skills/collect.md", "integrate/skills/full-gate.md",
            "integrate/skills/land.md", "micro/skills/evidence.md", "micro/skills/micro-bounds.md",
        )
        for rel in sites:
            with self.subTest(rel):
                self.assertIn(RETRY, texts[rel])
        # and no "at once" retry anywhere names another count
        for rel, text in texts.items():
            for m in re.finditer(r"again at once, ([^;.:]*)", text):
                with self.subTest(rel=rel, at=m.group(0)):
                    self.assertTrue(m.group(0).startswith(RETRY), m.group(0))

    def test_the_principle_the_retry_follows_still_forbids_the_timed_wait(self) -> None:
        with open(os.path.join(WORKFLOWS, "_shared", "principles.md"), encoding="utf-8") as fh:
            text = " ".join(fh.read().split())
        self.assertIn("Waiting is never a tool call of its own", text)
        self.assertIn("a loop whose only exit is the deadline, is a violation", text)


if __name__ == "__main__":
    unittest.main()
