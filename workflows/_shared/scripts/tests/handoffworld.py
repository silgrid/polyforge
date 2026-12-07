"""Test helpers for facts.py `handoff`: a capsule whose one task repo has
a bare origin of its own, and the artifacts a build's close writes beside
units.json (the work item, the plan's test-quality lines and pinned tests,
reconcile.json, the pushed branch and its push record), so a fixture can
start from a hand-off every item passes and break exactly one."""

import json
import os
import subprocess
import sys
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from .gitworld import Repo, git, write

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
FACTS = os.path.join(SCRIPTS, "facts.py")

WORK_ITEM = "## 目标\n\nanswer.txt holds the answer.\n\n## 验收\n- AC1 answer.txt reads 42\n"

QUALITY = ("Observes: the answer file a reader of the repo sees\n"
           "Expected from: the ticket's acceptance (42)\n"
           "Catches: an implementation that writes any other answer or none\n"
           "Stays green on: renaming the helper that writes the file\n")

PINNED_NONE = "\n## Pinned tests\n\nnone — no existing test reads answer.txt\n"


def reconcile(units: Sequence[str] = ("u1",), **over: Any) -> Dict[str, Any]:
    doc: Dict[str, Any] = {
        "acceptance": [{"ac": "AC1", "check": "sh test/check_test.sh", "result": "pass",
                        "changes_behavior": True, "can_fail": list(units)}],
        "behavior_changes": [{"what": "answer.txt holds 42", "why": "the ticket asks for it",
                              "who": "a reader of the repo"}],
    }
    doc.update(over)
    return doc


def capsule(tmp: str, name: str, base: Optional[Dict[str, str]] = None,
            repo_name: str = "app") -> Tuple[str, Repo]:
    """A capsule root `<tmp>/<name>` whose task repo has a bare origin
    holding its base commit on main (origin/main fetched)."""
    cap = os.path.join(tmp, name)
    origin = os.path.join(tmp, name + "-" + repo_name + "-origin.git")
    os.makedirs(origin, exist_ok=True)
    git(origin, "init", "-q", "--bare", "-b", "main")
    repo = Repo(os.path.join(cap, "repos", repo_name), base or {"app.go": "package app\n"})
    repo.git("remote", "add", "origin", origin)
    repo.git("push", "-q", "origin", "HEAD:refs/heads/main")
    repo.git("fetch", "-q", "origin")
    write(cap, {"capsule.json": json.dumps(
        {"work_item_id": "wi_350", "bundle_name": "develop", "repos": {repo_name: repo_name}})})
    return cap, repo


class RepoAt(Repo):
    """An existing repository (no init, no base commit)."""

    def __init__(self, path: str) -> None:  # noqa: super-init-not-called
        self.dir = path


def branch_of(cap: str) -> str:
    return "polyforge/" + os.path.basename(os.path.abspath(cap))


def push(cap: str, repo: Repo, unit: str = "u1") -> str:
    """The branch pushed at HEAD and the push recorded, as branch_push.py
    does it."""
    head = repo.head()
    repo.git("push", "-q", "origin", "HEAD:refs/heads/" + branch_of(cap))
    rec = os.path.join(cap, "artifacts", "build", "pushes.jsonl")
    os.makedirs(os.path.dirname(rec), exist_ok=True)
    name = os.path.basename(repo.dir)
    with open(rec, "a", encoding="utf-8") as f:
        f.write(json.dumps({"repo": name, "branch": branch_of(cap), "sha": head, "unit": unit,
                            "at": "2026-12-07T00:00:00Z"}) + "\n")
    return head


def complete(cap: str, repo: Optional[Repo] = None, plan_md: Optional[str] = None,
             units: Sequence[str] = ("u1",), recon: Optional[Dict[str, Any]] = None,
             work_item: str = WORK_ITEM) -> None:
    """The close's artifacts beside an existing plan (whose text ends
    inside its one-unit `## Units` section): the test-quality lines and a
    pinned-tests section appended, the work item, reconcile.json, and —
    given a repo — the branch pushed at HEAD."""
    if plan_md is None:
        with open(os.path.join(cap, "artifacts", "plan.md"), encoding="utf-8") as f:
            plan_md = f.read()
    if "Observes:" not in plan_md:
        plan_md = plan_md.rstrip("\n") + "\n" + QUALITY + PINNED_NONE
    write(cap, {
        "artifacts/plan.md": plan_md,
        "runtime-state/work-item.json": json.dumps({"id": "wi_350", "content": work_item}),
        "artifacts/build/reconcile.json": json.dumps(recon if recon is not None else reconcile(units)),
    })
    if repo is not None:
        push(cap, repo, units[-1] if units else "")


def run_handoff(cap: str, *extra: str, env_over: Optional[Mapping[str, str]] = None,
                out_name: str = "app") -> Tuple[int, Dict[str, Any], str]:
    out = os.path.join(cap, "artifacts", "build", "handoff-facts", out_name + ".json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "PF_", "BASH_"))}
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    if env_over:
        env.update(env_over)
    argv = [sys.executable, "-B", FACTS, "handoff", "--capsule", cap, "--json", "--out", out, *extra]
    p = subprocess.run(argv, cwd=cap, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
    if not os.path.exists(out):
        raise AssertionError("facts.py handoff wrote no result (exit %d): %s" % (p.returncode, p.stderr.decode()))
    with open(out, encoding="utf-8") as f:
        res = json.load(f)
    return p.returncode, res, p.stderr.decode()


def items(res: Mapping[str, Any]) -> List[str]:
    return [str(h.get("item", "")) for h in res["details"].get("hits", [])]
