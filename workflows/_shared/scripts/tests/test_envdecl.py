"""pfstep.envdecl: conformance/tables/env-decl-vectors.json, the table the
TypeScript judge (packages/execution/test/workflow-envdecl.test.ts) replays:
both must answer every vector the same."""

import json
import os
import unittest
from typing import Any, Dict

from pfstep import envdecl

TABLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "..",
                     "conformance", "tables", "env-decl-vectors.json")


def _load() -> Dict[str, Any]:
    with open(TABLE, encoding="utf-8") as f:
        table: Dict[str, Any] = json.load(f)
    return table


def _input(table: Dict[str, Any], v: Dict[str, Any]) -> str:
    t = v["text"] if "text" in v else json.dumps(v["doc"], ensure_ascii=False, separators=(",", ":"))
    for k, f in table["fill"].items():
        t = t.replace("⟦%s⟧" % k, f["prefix"] + f["repeat"] * f["times"])
    return t


class VectorsTest(unittest.TestCase):
    maxDiff = None

    def test_every_vector(self) -> None:
        table = _load()
        self.assertGreaterEqual(len(table["vectors"]), 30)
        for v in table["vectors"]:
            got = envdecl.check(_input(table, v))
            self.assertEqual({"problems": got.problems, "warnings": got.warnings},
                             {"problems": v["problems"], "warnings": v["warnings"]}, v["desc"])
            self.assertEqual(got.decl is not None, not v["problems"], v["desc"])

    def test_names(self) -> None:
        self.assertEqual(envdecl.env_name_of("staging.json"), ("staging", ""))
        self.assertEqual(envdecl.env_name_of("notes.md"), ("", "not a declaration: a declaration is <name>.json"))
        self.assertEqual(envdecl.env_name_of("Staging.json"), ("", 'the name "Staging" wants ^[a-z][a-z0-9-]{0,39}$'))


if __name__ == "__main__":
    unittest.main()
