"""A repository's environment declarations: ``.polyforge/envs/<name>.json``,
format ``pf-env/1`` — how an environment is deployed, checked and torn down,
and the names of the variables and credentials it needs; where it deploys
to and the keys stay on the host.

``check`` must answer exactly what the TypeScript judge answers
(packages/contract/src/contract/envdecl.ts); both read
conformance/tables/env-decl-vectors.json. A secret-shaped literal anywhere
or a key or value pf-env/1 does not know refuses the declaration; an
address-shaped literal only warns. No message repeats the literal.
"""

import json
import re
from typing import Any, Dict, List, NamedTuple, NoReturn, Optional, Pattern, Set, Tuple

from . import secretpat

ENV_DIR = ".polyforge/envs"
FORMAT = "pf-env/1"
MAX_BYTES = 65536
KINDS = ("personal", "shared", "production")
MAX_ENTRIES = 100
MAX_MINUTES = 1440

ENV_NAME = re.compile(r"^[a-z][a-z0-9-]{0,39}$", re.ASCII)
_VALUE_NAME = re.compile(r"^[A-Z][A-Z0-9_]{1,63}$", re.ASCII)
_CAPABILITY = re.compile(r"^[a-z][a-z0-9-]{0,39}$", re.ASCII)
_DIGEST = re.compile(r"sha256:[0-9a-fA-F]{64}(?![0-9A-Za-z_])", re.ASCII)
_BLANK = re.compile(r"^[\t\n\v\f\r ]*$", re.ASCII)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]", re.ASCII)

_H = r"[0-9A-Fa-f]{1,4}"
_OCTET = r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"


def _loopback(host: str) -> bool:
    h = host.lower()
    return h == "localhost" or h.endswith(".localhost") or h.startswith("127.") or h == "0.0.0.0" or h == "[::1]"


_ADDRESS: List[Tuple[str, Pattern[str], Any]] = [
    ("ip address", re.compile(r"(?<![0-9A-Za-z.])" + _OCTET + r"(?:\." + _OCTET + r"){3}(?![0-9A-Za-z]|\.[0-9A-Za-z])", re.ASCII),
     lambda m: not m.group(0).startswith("127.") and m.group(0) != "0.0.0.0"),
    ("ip address", re.compile(
        r"(?<![0-9A-Za-z:])(?:{h}(?::{h}){{7}}|{h}(?::{h}){{0,5}}::{h}(?::{h}){{0,5}}|{h}(?::{h}){{1,6}}::|::{h}(?::{h}){{1,6}})(?![0-9A-Za-z:])"
        .format(h=_H), re.ASCII),
     lambda m: True),
    ("url host", re.compile(r"(?<![0-9A-Za-z_])[A-Za-z][A-Za-z0-9+.-]*://(?:[^/\t\n\f\r @]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)", re.ASCII),
     lambda m: not _loopback(m.group(1))),
    ("user@host", re.compile(r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])", re.ASCII),
     lambda m: not _loopback(m.group(1))),
    ("home path", re.compile(r"(?<![A-Za-z0-9_.~$/-])/(?:home|Users)/[A-Za-z0-9_.-]+", re.ASCII), lambda m: True),
]


def secret_shape(text: str) -> str:
    """The first secret shape text carries ("" when none); a sha256 digest names content, not a key."""
    return secretpat.scan(_DIGEST.sub("sha256:", text)) or ""


def address_shapes(text: str) -> List[str]:
    """The address shapes text carries, each once, in the list's order."""
    out: List[str] = []
    for kind, pat, counts in _ADDRESS:
        if kind in out:
            continue
        if any(counts(m) for m in pat.finditer(text)):
            out.append(kind)
    return out


class Check(NamedTuple):
    decl: Optional[Dict[str, Any]]
    problems: List[str]
    warnings: List[str]


class _Refusal(Exception):
    pass


def _refuse(field: str, why: str) -> NoReturn:
    raise _Refusal("%s: %s" % (field, why))


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _fields(v: Any, field: str, required: Tuple[str, ...], optional: Tuple[str, ...] = ()) -> Dict[str, Any]:
    if not isinstance(v, dict):
        _refuse(field or "declaration", "want an object")
    known = required + optional
    unknown = sorted(k for k in v if k not in known)
    def sub(k: str) -> str:
        return k if field == "" else field + "." + k

    if unknown:
        _refuse(sub(unknown[0]), "unknown key (want %s)" % ", ".join(known))
    for k in required:
        if k not in v:
            _refuse(sub(k), "missing")
    return v


def _command(v: Any, field: str) -> str:
    if not isinstance(v, str) or _BLANK.match(v) or len(v) > 4000 or "\0" in v:
        _refuse(field, "want a command of 1–4000 characters")
    return v


def _minutes(v: Any, field: str) -> int:
    if not _is_number(v) or v != v or v in (float("inf"), float("-inf")) or v != int(v) or not 1 <= v <= MAX_MINUTES:
        _refuse(field, "want a whole number of minutes, 1–%d" % MAX_MINUTES)
    return int(v)


def _step(v: Any, field: str) -> Dict[str, Any]:
    o = _fields(v, field, ("run", "timeout_minutes"))
    return {"run": _command(o["run"], field + ".run"), "timeout_minutes": _minutes(o["timeout_minutes"], field + ".timeout_minutes")}


def _list(v: Any, field: str) -> List[Any]:
    if not isinstance(v, list) or len(v) > MAX_ENTRIES:
        _refuse(field, "want a list of at most %d entries" % MAX_ENTRIES)
    return v


def _named(v: Any, field: str, seen: Set[str]) -> List[Dict[str, str]]:
    out: List[Dict[str, str]] = []
    for i, item in enumerate(_list(v, field)):
        at = "%s[%d]" % (field, i)
        o = _fields(item, at, ("name", "purpose"))
        name = o["name"]
        if not isinstance(name, str) or not _VALUE_NAME.match(name):
            _refuse(at + ".name", "want ^[A-Z][A-Z0-9_]{1,63}$")
        if name in seen:
            _refuse(at + ".name", "%s is declared twice (vars and credentials share one name space)" % name)
        seen.add(name)
        p = o["purpose"]
        if not isinstance(p, str) or _BLANK.match(p) or len(p) > 200 or _CONTROL.search(p):
            _refuse(at + ".purpose", "want one line of 1–200 characters")
        out.append({"name": name, "purpose": p})
    return out


def _shape(doc: Any) -> Dict[str, Any]:
    o = _fields(doc, "", ("format", "kind", "deploy", "vars", "credentials"), ("health", "teardown", "e2e", "requires"))
    if o["format"] != FORMAT:
        _refuse("format", 'want "%s"' % FORMAT)
    kind = o["kind"]
    if not isinstance(kind, str) or kind not in KINDS:
        _refuse("kind", "want personal, shared or production")
    decl: Dict[str, Any] = {"format": FORMAT, "kind": kind, "deploy": _step(o["deploy"], "deploy")}
    if "health" in o:
        decl["health"] = _step(o["health"], "health")
    if "teardown" in o:
        decl["teardown"] = {"run": _command(_fields(o["teardown"], "teardown", ("run",))["run"], "teardown.run")}
    if "e2e" in o:
        if kind != "shared":
            _refuse("e2e", "only a shared environment runs e2e")
        decl["e2e"] = _step(o["e2e"], "e2e")
    seen: Set[str] = set()
    decl["vars"] = _named(o["vars"], "vars", seen)
    decl["credentials"] = _named(o["credentials"], "credentials", seen)
    if "requires" in o:
        caps: List[str] = []
        for i, c in enumerate(_list(o["requires"], "requires")):
            if not isinstance(c, str) or not _CAPABILITY.match(c):
                _refuse("requires[%d]" % i, "want a capability id, ^[a-z][a-z0-9-]{0,39}$")
            if c in caps:
                _refuse("requires[%d]" % i, "%s is listed twice" % c)
            caps.append(c)
        decl["requires"] = caps
    return decl


def _strings(v: Any, at: str, out: List[Tuple[str, str]]) -> None:
    if isinstance(v, str):
        out.append((at, v))
    elif isinstance(v, list):
        for i, x in enumerate(v):
            _strings(x, "%s[%d]" % (at, i), out)
    elif isinstance(v, dict):
        for k in sorted(v):
            sub = k if at == "" else at + "." + k
            out.append((sub, k))
            _strings(v[k], sub, out)


def _secret_problem(field: str, shape: str) -> str:
    return "%s: carries a secret-shaped literal (%s): keep the value on the host and declare only its name" % (field, shape)


def _no_constant(name: str) -> Any:
    raise ValueError("not JSON: " + name)


def check(text: str) -> Check:
    """One declaration's text judged: problems (secret-shaped fields first,
    then the first shape defect) and address warnings."""
    problems: List[str] = []
    warnings: List[str] = []
    if len(text.encode("utf-8", "surrogatepass")) > MAX_BYTES:
        s = secret_shape(text)
        if s:
            problems.append(_secret_problem("declaration", s))
        problems.append("declaration: larger than %d bytes" % MAX_BYTES)
        return Check(None, problems, warnings)
    try:
        doc = json.loads(text, parse_constant=_no_constant)
    except ValueError:
        s = secret_shape(text)
        if s:
            problems.append(_secret_problem("declaration", s))
        problems.append("declaration: not valid JSON")
        return Check(None, problems, warnings)
    found: List[Tuple[str, str]] = []
    _strings(doc, "", found)
    keyed: Set[str] = set()
    for at, s in found:
        field = at or "declaration"
        shape = secret_shape(s)
        if shape and field not in keyed:
            keyed.add(field)
            problems.append(_secret_problem(field, shape))
    if not problems:
        s = secret_shape(text)  # a value a repeated key dropped is still in the file
        if s:
            problems.append(_secret_problem("declaration", s))
    warned: Set[str] = set()
    for at, s in found:
        field = at or "declaration"
        kinds = address_shapes(s)
        if not kinds or field in warned:
            continue
        warned.add(field)
        warnings.append("%s: an address-shaped literal (%s): name a variable and keep the value on the host" % (field, ", ".join(kinds)))
    decl: Optional[Dict[str, Any]] = None
    try:
        decl = _shape(doc)
    except _Refusal as err:
        problems.append(str(err))
    return Check(decl if not problems else None, problems, warnings)


def env_name_of(file: str) -> Tuple[str, str]:
    """(name, "") from a declaration file's base name, or ("", why not)."""
    if not file.endswith(".json"):
        return "", "not a declaration: a declaration is <name>.json"
    name = file[:-len(".json")]
    if not ENV_NAME.match(name):
        return "", "the name %s wants ^[a-z][a-z0-9-]{0,39}$" % json.dumps(name, ensure_ascii=False)
    return name, ""


def is_env_path(path: str) -> bool:
    """A path under a repository's .polyforge/envs/ (its root only)."""
    return path.startswith(ENV_DIR + "/")
