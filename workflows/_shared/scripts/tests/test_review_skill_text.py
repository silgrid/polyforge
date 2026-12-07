"""The review skill says how to read a unit whose replay could not run
(facts.py build's `not_runnable`) or was killed at its own limit: it has
no red evidence, the hand-off gate's item, never made up for by reading
the code; it is not the exit 2 a review retries. Compared with whitespace
folded, as the lane's other text contracts are."""

import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
WORKFLOWS = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
REVIEW_SKILL = os.path.join(WORKFLOWS, "_shared", "skills", "review.md")


def folded(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return " ".join(f.read().split())


class ReviewSkillTextTest(unittest.TestCase):
    def test_review_treats_not_runnable_as_missing_red_evidence(self) -> None:
        skill = folded(REVIEW_SKILL)
        self.assertIn("A unit whose replay is `not_runnable` or was killed at its own limit has no red evidence: the same gate item, never made up for by reading the code.", skill)
        # step 1's exit 2 (retried, then blocked) is not where not_runnable goes
        retry = skill[skill.index("Exit 2 is not judged"):skill.index("2. **Run the evidence.**")]
        self.assertNotIn("not_runnable", retry)
        # the sentences other contracts pin stay
        self.assertIn("Run two faces over the current tree:", skill)


if __name__ == "__main__":
    unittest.main()
