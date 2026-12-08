"""The hand-off gate's added-line checks over one task repo's change: the
lints (fixed waits in e2e suites, test hermeticity, swallowed errors),
the relaxed gates and their exceptions, the per-unit push and the
repository's declared hand-off checks.

Rules come in four families — ``fixed_wait``, ``hermetic``, ``swallow``,
``relax`` — each a name, a scope (``tests``, ``e2e``, ``shell``, ``all``,
or comma-separated globs) and a regular expression searched in each line
the change adds. The repository adds and removes rules in its
``.polyforge/verify-scope.conf``, read at the change's base so a change
never loosens the rules that judge it:

    handoff_rule=<family>|<name>|<scope>|<regex>   a rule of its own
    handoff_rule_off=<name>                         a default rule dropped
    relax_path=<glob>                               every added line there relaxes a gate
    golden_path=<glob>                              a golden file (reconcile's behavior table)
    handoff_check=<name>|<command>                  run in the repo, PF_CHANGE_BASE set; exit 1 refuses
    handoff_exempt=<glob>                           no added-line rule there (the gate's own fixtures)

Beside the rules, every file the change leaves under ``.polyforge/envs/``
is read whole at HEAD (pfstep/envdecl.py): a secret-shaped literal or a
declaration pf-env/1 refuses is a hit, an address-shaped literal a notice.

A hit is excepted only by an exception on its line (or the comment line
right above it, or — for a removal — an added line of its hunk):

    pf-relax: <reason>; until=YYYY-MM-DD; by=<approver>; approval=decided:<n> | note:<id>

and every exception is itself a relaxation: its approval must be one of
the work item's decided rulings, or a run note a maintainer agreed to.
"""

import datetime
import json
import os
import re
import shutil
from typing import Any, Callable, Dict, List, Mapping, NamedTuple, Optional, Pattern, Sequence, Set, Tuple

from . import envdecl, goglob, proc

GitRead = Callable[..., Tuple[str, Optional[str]]]

FAMILIES = ("fixed_wait", "hermetic", "swallow", "relax")
ITEM_OF = {"fixed_wait": "D12", "hermetic": "D13", "swallow": "D14", "relax": "D15"}
CONF = ".polyforge/verify-scope.conf"
PUSHES = "artifacts/build/pushes.jsonl"
BRANCH_PREFIX = "polyforge/"

SHELL_GLOBS = ("*.sh", "*.bash", "*.bats", "Makefile", "*/Makefile", "*.mk", "Dockerfile*", "*/Dockerfile*",
               ".github/workflows/*", ".gitlab-ci.yml")
LINT_CONFIG_GLOBS = (".eslintrc*", "*/.eslintrc*", "eslint.config.*", "*/eslint.config.*", ".golangci.y*ml",
                     "ruff.toml", ".ruff.toml", "*/ruff.toml", "mypy.ini", "setup.cfg", "pyproject.toml",
                     "*/pyproject.toml", "tsconfig*.json", "*/tsconfig*.json", "biome.json*", ".flake8")
LOOP_RE = re.compile(r"\b(for|while|until|loop|poll\w*|retry\w*|eventually|waitFor\w*|expect\.poll)\b", re.IGNORECASE)
LOOP_WINDOW = 5

# conf keys a change loosens the verification bar by removing (a check,
# a forced full run, a rule, an environment setting or a fingerprinted
# tool, which widen what a reuse accepts) or by adding (a wider micro lane, a rule
# turned off, a red read as not runnable)
GATE_KEYS_REMOVED = ("fast_gate", "full_command", "scoped_command", "check", "check_requires_env",
                     "check_requires_cmd", "forced_full", "e2e_map", "suite_glob", "test_glob", "smoke_suite",
                     "handoff_rule", "handoff_check", "golden_path", "relax_path", "micro_check", "release_check",
                     "env_umask", "env_tool")
GATE_KEYS_ADDED = ("micro_path", "handoff_rule_off", "handoff_exempt", "not_runnable_rule")

_DURATION_KEY = r"(\w*(?:timeout|budget|deadline|wall_minutes|tool_minutes|max_?duration)\w*)"
_NUMBER = re.compile(_DURATION_KEY + r"""["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)\s*(ms|s|m|h|min)?\b""",
                     re.IGNORECASE)
_EXCEPTION = re.compile(r"pf-relax:\s*(.*?)\s*(?:\*/|-->)?\s*$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")


class Rule(NamedTuple):
    family: str
    name: str
    scope: str
    pattern: Pattern[str]
    loop_ok: bool = False
    file_lacks: str = ""


def _r(family: str, name: str, scope: str, regex: str, loop_ok: bool = False, file_lacks: str = "",
       flags: int = 0) -> Rule:
    return Rule(family, name, scope, re.compile(regex, flags), loop_ok, file_lacks)


DEFAULT_RULES: Tuple[Rule, ...] = (
    _r("fixed_wait", "wait-for-timeout", "e2e", r"\bwaitForTimeout\s*\("),
    _r("fixed_wait", "cy-wait-ms", "e2e", r"\bcy\.wait\(\s*\d"),
    _r("fixed_wait", "promise-sleep", "e2e", r"new\s+Promise\s*\([^)]*=>\s*setTimeout\s*\("),
    _r("fixed_wait", "sleep-call", "e2e",
       r"\b(?:time\.Sleep|time\.sleep|asyncio\.sleep|Thread\.sleep)\s*\(|\bawait\s+(?:sleep|delay|wait)\s*\(|^\s*sleep\s+[0-9]",
       loop_ok=True),
    _r("hermetic", "host-home-path", "tests",
       r"(?<![\w.~$/-])/(?:home|Users)/[A-Za-z0-9_.-]+|(?<![\w.~$/-])/root/|[A-Za-z]:\\\\?Users\\\\?"),
    _r("hermetic", "real-home", "tests",
       r"\bos\.homedir\s*\(|\bos\.UserHomeDir\s*\(|\bPath\.home\s*\(|expanduser\(\s*['\"]~"),
    _r("hermetic", "fixed-port", "tests",
       r"\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\s*:\s*(?!0\b)\d{2,5}\b|\.listen\(\s*(?!0\b)\d{2,5}\b"),
    _r("hermetic", "host-etc-write", "tests",
       r"(?:>>?|\btee\b(?:\s+-a)?)\s*/etc/|\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|WriteFile)\s*\(\s*['\"]/etc/"
       r"|open\(\s*['\"]/etc/[^'\"]*['\"]\s*,\s*['\"][wa]|\bsed\s+-i\b[^|;]*\s/etc/"),
    _r("hermetic", "locale-default", "tests",
       r"\.toLocale(?:Date|Time)?String\(\s*\)|\bIntl\.\w+Format\(\s*\)|\blocale\.setlocale\("),
    _r("swallow", "missing-tool-skip", "shell,tests",
       r"\b(?:command\s+-v|which|type)\s+[^|&;]+\|\|\s*(?:echo\b|true\b|:|exit\s+0\b|return\s+0\b)"),
    _r("swallow", "or-true", "shell,tests", r"\|\|\s*(?:true|:)\s*(?:[;)&#]|$)"),
    _r("swallow", "or-exit-0", "shell,tests", r"\|\|\s*exit\s+0\b"),
    _r("swallow", "set-plus-e", "shell,tests", r"^\s*set\s+\+e\b"),
    _r("swallow", "pipe-no-pipefail", "*.sh,*.bash", r"(?<!\|)\|(?!\|)\s*(?:tail|head|grep|tee|less|sort)\b",
       file_lacks="pipefail"),
    _r("swallow", "except-pass", "tests", r"^\s*except\b[^:]*:\s*pass\s*$"),
    _r("swallow", "empty-catch", "tests", r"\bcatch\s*(?:\(\s*\w*\s*\))?\s*\{\s*\}|\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)"),
    _r("relax", "skip-added", "tests",
       r"\bt\.Skip|\.skip\(|\bxit\(|\bxdescribe\(|\btest\.skip|\btest\.fixme\(|\.only\(|@pytest\.mark\.(?:skip|xfail)"
       r"|\bpytest\.(?:skip|xfail|importorskip)\(|@unittest\.skip|\bxfail\b|#\[ignore\]|\{\s*skip\s*:\s*(?:true|['\"])"),
    _r("relax", "lint-suppression", "all",
       r"eslint-disable|//\s*nolint|#\s*noqa|#\s*type:\s*ignore|@ts-ignore|@ts-expect-error|#\s*pylint:\s*disable"
       r"|biome-ignore|#!?\[allow\(|@SuppressWarnings"),
    _r("relax", "lint-config-downgrade", ",".join(LINT_CONFIG_GLOBS),
       r"\b(?:off|warn|false|ignore\w*|disable\w*|exclude\w*)\b", flags=re.IGNORECASE),
)


class Conf(NamedTuple):
    rules: List[Rule]
    relax_paths: List[str]
    golden_paths: List[str]
    checks: List[Tuple[str, str]]
    problems: List[str]
    exempt: List[str]


def read_conf(text: str) -> Conf:
    rules = list(DEFAULT_RULES)
    off: Set[str] = set()
    relax: List[str] = []
    golden: List[str] = []
    checks: List[Tuple[str, str]] = []
    problems: List[str] = []
    exempt: List[str] = []
    for n, raw in enumerate(text.split("\n"), 1):
        line = raw.lstrip(" \t")
        if not line or line.startswith("#"):
            continue
        key, sep, val = line.partition("=")
        if not sep:
            continue
        val = val.strip()
        if key == "handoff_rule":
            parts = val.split("|", 3)
            if len(parts) != 4 or parts[0] not in FAMILIES or not parts[1] or not parts[2] or not parts[3]:
                problems.append("%s:%d: handoff_rule wants <family>|<name>|<scope>|<regex>" % (CONF, n))
                continue
            try:
                rules.append(Rule(parts[0], parts[1], parts[2], re.compile(parts[3])))
            except re.error as err:
                problems.append("%s:%d: handoff_rule %s: %s" % (CONF, n, parts[1], err))
        elif key == "handoff_rule_off" and val:
            off.add(val)
        elif key == "relax_path" and val:
            relax.append(val)
        elif key == "golden_path" and val:
            golden.append(val)
        elif key == "handoff_exempt" and val:
            exempt.append(val)
        elif key == "handoff_check":
            name, bar, cmd = val.partition("|")
            if not bar or not name.strip() or not cmd.strip():
                problems.append("%s:%d: handoff_check wants <name>|<command>" % (CONF, n))
                continue
            checks.append((name.strip(), cmd.strip()))
    return Conf([r for r in rules if r.name not in off], relax, golden, checks, problems, exempt)


class Hunk(NamedTuple):
    removed: List[str]
    added: List[Tuple[int, str]]


class Change:
    """One repo's committed change since its base: per path its hunks,
    and the file at HEAD read on demand."""

    def __init__(self, repo: str, directory: str, base: str, git_read: GitRead) -> None:
        self.repo = repo
        self.dir = directory
        self.base = base
        self._git = git_read
        self.files: Dict[str, List[Hunk]] = {}
        self._heads: Dict[str, List[str]] = {}
        self.error = ""
        out, err = git_read(directory, "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", base + "..HEAD")
        if err is not None:
            self.error = "git diff %s..HEAD failed: %s" % (base[:12], err)
            return
        path = ""
        cur: Optional[Hunk] = None
        line_no = 0
        for line in out.split("\n"):
            if line.startswith("diff --git "):
                cur = None
                i = line.rfind(" b/")
                path = line[i + 3:] if i >= 0 else ""
            elif line.startswith("--- ") or line.startswith("+++ "):
                continue
            elif line.startswith("@@"):
                m = _HUNK.match(line)
                line_no = int(m.group(1)) if m else 0
                cur = Hunk([], [])
                self.files.setdefault(path, []).append(cur)
            elif cur is not None and line.startswith("+"):
                cur.added.append((line_no, line[1:]))
                line_no += 1
            elif cur is not None and line.startswith("-"):
                cur.removed.append(line[1:])

    def head_text(self, path: str) -> Optional[str]:
        """The file at HEAD, or None when HEAD has none (a deletion)."""
        out, err = self._git(self.dir, "show", "HEAD:" + path)
        return out if err is None else None

    def head_lines(self, path: str) -> List[str]:
        if path not in self._heads:
            out, err = self._git(self.dir, "show", "HEAD:" + path)
            self._heads[path] = out.split("\n") if err is None else []
        return self._heads[path]


def in_scope(scope: str, path: str, is_test: Callable[[str], bool], is_suite: Callable[[str], bool]) -> bool:
    for part in scope.split(","):
        part = part.strip()
        if part == "all":
            if not path.endswith(".md"):
                return True
        elif part == "tests":
            if is_test(path):
                return True
        elif part == "e2e":
            if is_suite(path):
                return True
        elif part == "shell":
            if any(goglob.case_match(g, path) for g in SHELL_GLOBS):
                return True
        elif part and goglob.case_match(part, path):
            return True
    return False


class Finding(NamedTuple):
    family: str
    rule: str
    path: str
    line: int
    text: str
    exception: str


def _exception_near(ch: Change, path: str, line: int, text: str, hunk: Hunk) -> str:
    m = _EXCEPTION.search(text)
    if m:
        return m.group(1)
    head = ch.head_lines(path)
    if 2 <= line <= len(head) + 1:
        m = _EXCEPTION.search(head[line - 2])
        if m:
            return m.group(1)
    if line == 0:
        for _, t in hunk.added:
            m = _EXCEPTION.search(t)
            if m:
                return m.group(1)
    return ""


def _looped(ch: Change, path: str, line: int, text: str) -> bool:
    if LOOP_RE.search(text):
        return True
    head = ch.head_lines(path)
    lo = max(0, line - 1 - LOOP_WINDOW)
    return any(LOOP_RE.search(t) for t in head[lo:max(0, line - 1)])


def lint(ch: Change, conf: Conf, is_test: Callable[[str], bool], is_suite: Callable[[str], bool]) -> List[Finding]:
    """Every rule hit on the change's added lines (one per line, the
    first rule that hits it), the relaxed gates of its paired and removed
    lines, and the added lines of a declared relax path."""
    out: List[Finding] = []
    for path in sorted(ch.files):
        hunks = ch.files[path]
        if any(goglob.case_match(g, path) for g in conf.exempt):
            continue  # declaring the exemption was the relaxation, signed off then
        rules = [r for r in conf.rules if in_scope(r.scope, path, is_test, is_suite)]
        lacks: Dict[str, bool] = {}
        relax_file = any(goglob.case_match(g, path) for g in conf.relax_paths)
        for h in hunks:
            for n, text in h.added:
                got: Optional[Tuple[str, str]] = None
                for r in rules:
                    if not r.pattern.search(text):
                        continue
                    if r.file_lacks:
                        if r.file_lacks not in lacks:
                            lacks[r.file_lacks] = r.file_lacks not in "\n".join(ch.head_lines(path))
                        if not lacks[r.file_lacks]:
                            continue
                    if r.loop_ok and _looped(ch, path, n, text):
                        continue
                    got = (r.family, r.name)
                    break
                if got is None and relax_file and text.strip() and not _EXCEPTION.search(text):
                    got = ("relax", "relax-path")
                if got is not None:
                    out.append(Finding(got[0], got[1], path, n, text.strip(), _exception_near(ch, path, n, text, h)))
            out.extend(_raised_numbers(ch, path, h))
            if path == CONF or path.endswith("/" + CONF):
                out.extend(_conf_relaxations(ch, path, h))
    return out


def _seconds(value: str, unit: str) -> float:
    v = float(value)
    u = (unit or "").lower()
    return v * {"ms": 0.001, "s": 1.0, "m": 60.0, "min": 60.0, "h": 3600.0}.get(u, 1.0)


def _raised_numbers(ch: Change, path: str, h: Hunk) -> List[Finding]:
    """A timeout or budget whose value the hunk raises (the same key on a
    removed and an added line, the added value larger)."""
    if path.endswith(".md"):
        return []
    before: Dict[str, float] = {}
    for t in h.removed:
        for m in _NUMBER.finditer(t):
            before[m.group(1).lower()] = _seconds(m.group(2), m.group(3) or "")
    out: List[Finding] = []
    for n, t in h.added:
        for m in _NUMBER.finditer(t):
            key = m.group(1).lower()
            if key in before and _seconds(m.group(2), m.group(3) or "") > before[key]:
                out.append(Finding("relax", "timeout-raised", path, n, t.strip(), _exception_near(ch, path, n, t, h)))
                break
    return out


def _conf_relaxations(ch: Change, path: str, h: Hunk) -> List[Finding]:
    out: List[Finding] = []
    for t in h.removed:
        key = t.lstrip(" \t").partition("=")[0]
        if key in GATE_KEYS_REMOVED:
            out.append(Finding("relax", "selection-rule", path, 0, "removed: " + t.strip(),
                               _exception_near(ch, path, 0, "", h)))
    for n, t in h.added:
        key = t.lstrip(" \t").partition("=")[0]
        if key in GATE_KEYS_ADDED:
            out.append(Finding("relax", "selection-rule", path, n, t.strip(), _exception_near(ch, path, n, t, h)))
    return out


class Approvals:
    """What an exception's approval may cite: the work item's decided
    rulings (their count) and the run notes, read once on demand."""

    def __init__(self, decided: int, notes: Callable[[], Tuple[Dict[str, Dict[str, Any]], str]]) -> None:
        self.decided = decided
        self._notes = notes
        self._got: Optional[Tuple[Dict[str, Dict[str, Any]], str]] = None

    def notes(self) -> Tuple[Dict[str, Dict[str, Any]], str]:
        if self._got is None:
            self._got = self._notes()
        return self._got


def judge_exception(exc: str, today: datetime.date, ap: Approvals) -> Tuple[str, Dict[str, str]]:
    """Why an exception does not except its hit ("" when it does), and
    its fields."""
    parts = [p.strip() for p in exc.split(";")]
    fields: Dict[str, str] = {"reason": parts[0] if parts else ""}
    for p in parts[1:]:
        k, sep, v = p.partition("=")
        if sep:
            fields[k.strip().lower()] = v.strip()
    if not exc.strip():
        return "no `pf-relax:` exception on its line (reason; until=YYYY-MM-DD; by=<approver>; approval=decided:<n>|note:<id>)", fields
    if not fields["reason"] or "=" in fields["reason"]:
        return "its exception states no reason", fields
    until = fields.get("until", "")
    if not _DATE.match(until):
        return "its exception has no until=YYYY-MM-DD", fields
    try:
        if datetime.date.fromisoformat(until) < today:
            return "its exception expired (until=%s)" % until, fields
    except ValueError:
        return "its exception's until=%s is no date" % until, fields
    if not fields.get("by"):
        return "its exception names no approver (by=)", fields
    approval = fields.get("approval", "")
    kind, sep, ref = approval.partition(":")
    if not sep or not ref:
        return "its exception cites no approval (approval=decided:<n> or approval=note:<id>)", fields
    if kind == "decided":
        if not ref.isdigit() or not 1 <= int(ref) <= ap.decided:
            return "approval=%s names no decided ruling of the work item (it has %d)" % (approval, ap.decided), fields
        return "", fields
    if kind == "note":
        notes, why = ap.notes()
        if why:
            return "approval=%s cannot be checked: the run notes are unreadable (%s)" % (approval, why), fields
        note = notes.get(ref)
        if note is None:
            return "approval=%s names no run note of the work item" % approval, fields
        if note.get("state") != "agreed":
            return "approval=%s: the run note is %s, not agreed by a maintainer" % (approval, note.get("state") or "open"), fields
        return "", fields
    return "approval=%s is neither decided:<n> nor note:<id>" % approval, fields


def run_notes(environ: Mapping[str, str]) -> Tuple[Dict[str, Dict[str, Any]], str]:
    """The work item's run notes (`pf --json step note list`): id -> note,
    or why they cannot be read."""
    pf = shutil.which("pf", path=environ.get("PATH", ""))
    if pf is None:
        return {}, "pf is not on PATH"
    c = proc.run([pf, "--json", "step", "note", "list"], env=dict(environ), timeout=120.0)
    if c.exit_code != 0 or c.error:
        tail = c.stderr.decode("utf-8", "replace").strip().split("\n")[-1:]
        return {}, "pf step note list: %s %s" % (c.error or "exit %d" % c.exit_code, " ".join(tail))
    try:
        doc = json.loads(c.stdout.decode("utf-8", "replace"))
    except ValueError as err:
        return {}, "pf step note list: not JSON: %s" % err
    rows = doc.get("notes") if isinstance(doc, dict) else doc
    if not isinstance(rows, list):
        return {}, "pf step note list: no notes list"
    return {str(n["id"]): n for n in rows if isinstance(n, dict) and isinstance(n.get("id"), str)}, ""


def branch_of(capsule_dir: str) -> str:
    """The work item's feature branch: the one publish opens its PR from."""
    return BRANCH_PREFIX + os.path.basename(os.path.abspath(capsule_dir))


def read_pushes(capsule_dir: str) -> Tuple[List[Dict[str, Any]], str]:
    try:
        with open(os.path.join(capsule_dir, PUSHES), encoding="utf-8") as f:
            raw = f.read()
    except FileNotFoundError:
        return [], ""
    except OSError as err:
        return [], str(err)
    out: List[Dict[str, Any]] = []
    for line in raw.split("\n"):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            out.append(d)
    return out, ""


def check_pushes(capsule_dir: str, repo: str, directory: str, units: Sequence[Tuple[str, str]],
                 git_read: GitRead, timeout: float) -> List[Dict[str, Any]]:
    """D16: the branch on origin is HEAD, and every unit's implementation
    commit is inside a push the record holds."""
    branch = branch_of(capsule_dir)
    out: List[Dict[str, Any]] = []
    head, err = git_read(directory, "rev-parse", "HEAD")
    head = head.strip()
    remote, err2 = git_read(directory, "ls-remote", "origin", "refs/heads/" + branch, timeout=timeout)
    if err2 is not None:
        out.append({"item": "D16", "repo": repo, "reason": "origin cannot be read for %s: %s" % (branch, err2)})
    else:
        sha = remote.split()[0] if remote.split() else ""
        if not sha:
            out.append({"item": "D16", "repo": repo, "reason": "%s is not on origin: push it (branch_push.py)" % branch})
        elif err is None and sha != head:
            out.append({"item": "D16", "repo": repo,
                        "reason": "%s on origin is %s, not HEAD %s: push it (branch_push.py)" % (branch, sha[:12], head[:12])})
    pushes, why = read_pushes(capsule_dir)
    if why:
        out.append({"item": "D16", "repo": repo, "reason": "%s is unreadable: %s" % (PUSHES, why)})
        return out
    shas = [str(p.get("sha", "")) for p in pushes if p.get("repo") == repo and p.get("sha")]
    for uid, impl in units:
        if not impl:
            continue
        if any(s == impl or git_read(directory, "merge-base", "--is-ancestor", impl, s)[1] is None for s in shas):
            continue
        out.append({"item": "D16", "repo": repo, "unit": uid,
                    "reason": "no recorded push holds its implementation commit %s: push after each verified unit" % impl[:12]})
    return out


def run_checks(directory: str, repo: str, base: str, checks: Sequence[Tuple[str, str]],
               environ: Mapping[str, str], timeout: float) -> List[Dict[str, Any]]:
    """D17: each declared hand-off check, in the repo, PF_CHANGE_BASE the
    change's base; exit 0 passes, any other exit refuses."""
    out: List[Dict[str, Any]] = []
    env = dict(environ)
    env["PF_CHANGE_BASE"] = base
    for name, cmd in checks:
        c = proc.run(["sh", "-c", cmd], cwd=directory, env=env, timeout=timeout)
        if c.exit_code == 0 and not c.error and not c.timed_out:
            continue
        text = (c.stdout + c.stderr).decode("utf-8", "replace").strip().split("\n")
        tail = " | ".join(t for t in text[-3:] if t.strip())
        how = "timed out" if c.timed_out else (c.error or "exit %d" % c.exit_code)
        out.append({"item": "D17", "repo": repo, "path": name,
                    "reason": "hand-off check %s: %s%s" % (name, how, (": " + tail) if tail else "")})
    return out


def findings_hits(repo: str, findings: Sequence[Finding], today: datetime.date,
                  ap: Approvals) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """The hits (a lint finding without an exception, a relaxation or an
    exception that does not stand) and the relaxations listed for review
    (every relax-family finding and every excepted lint finding)."""
    hits: List[Dict[str, Any]] = []
    relaxations: List[Dict[str, Any]] = []
    for f in findings:
        where = "%s:%d" % (f.path, f.line) if f.line else f.path
        if f.family != "relax" and not f.exception:
            hits.append({"item": ITEM_OF[f.family], "repo": repo, "path": f.path,
                         "reason": "%s at %s: %s" % (f.rule, where, f.text[:160])})
            continue
        why, fields = judge_exception(f.exception, today, ap)
        rel: Dict[str, Any] = {"repo": repo, "path": f.path, "line": f.line, "family": f.family,
                               "rule": f.rule, "text": f.text[:200]}
        for k in ("reason", "until", "by", "approval"):
            if fields.get(k):
                rel[k] = fields[k]
        if why:
            rel["problem"] = why
            hits.append({"item": "D15", "repo": repo, "path": f.path,
                         "reason": "%s at %s relaxes a gate and %s: needs approval" % (f.rule, where, why)})
        relaxations.append(rel)
    return hits, relaxations


def check_envs(ch: Change) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """D18: the environment declarations the change leaves — the hits (a
    secret-shaped literal in any file under .polyforge/envs/, a declaration
    pf-env/1 refuses) and the notices (an address-shaped literal)."""
    hits: List[Dict[str, Any]] = []
    notices: List[Dict[str, Any]] = []
    for path in sorted(ch.files):
        if not envdecl.is_env_path(path):
            continue
        text = ch.head_text(path)
        if text is None:
            continue
        rel = path[len(envdecl.ENV_DIR) + 1:]
        if "/" in rel or not rel.endswith(".json"):
            shape = envdecl.secret_shape(text)
            if shape:
                hits.append({"item": "D18", "repo": ch.repo, "path": path,
                             "reason": "carries a secret-shaped literal (%s): keep the value on the host" % shape})
            continue
        name, why = envdecl.env_name_of(rel)
        if why:
            hits.append({"item": "D18", "repo": ch.repo, "path": path, "reason": why})
        got = envdecl.check(text)
        for p in got.problems:
            hits.append({"item": "D18", "repo": ch.repo, "path": path, "reason": "env %s: %s" % (name or rel, p)})
        for w in got.warnings:
            notices.append({"repo": ch.repo, "path": path, "notice": "env %s: %s" % (name or rel, w)})
    return hits, notices
