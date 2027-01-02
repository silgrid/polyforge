#!/usr/bin/env python3
"""Verify that the AIHub HTTP route table in reference.md matches every
route registered in internal/aihub/server/*.go and that its intro names
every route registration entry function without omitting any group.

Exit code is 0 iff Go routes, the table, and the intro match with zero
violations. Run from anywhere; paths are resolved relative to this file.
"""
import re
import sys
from pathlib import Path

DOC_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = DOC_DIR.parent.parent.parent
SERVER_DIR = REPO_ROOT / "internal" / "aihub" / "server"
REFERENCE_MD = DOC_DIR / "reference.md"

SECTION_START = "### 4.1 HTTP routes <!-- §4.1 -->"
HANDLE_RE = re.compile(r'\.Handle(?:Func)?\(\s*"([^"]+)"')
ROUTES_FN_RE = re.compile(r"func\s*\([^)]*\*Server\)\s*([A-Za-z0-9_]*Routes)\s*\(")
LINE_COMMENT_RE = re.compile(r"//[^\n]*")
PAREN_NOTE_RE = re.compile(r"\s*\([^)]*\)")
BACKTICK_RE = re.compile(r"`([^`]+)`")
UNESCAPED_PIPE_RE = re.compile(r"(?<!\\)\|")


def load_go_routes():
    """Return (set of (method, path), sorted list of registration function names)."""
    routes = set()
    reg_fns = {"routes()"}
    for path in sorted(SERVER_DIR.glob("*.go")):
        if path.name.endswith("_test.go"):
            continue
        text = LINE_COMMENT_RE.sub("", path.read_text(encoding="utf-8"))
        for fn in ROUTES_FN_RE.findall(text):
            reg_fns.add(fn)
        for pattern in HANDLE_RE.findall(text):
            parts = pattern.split(None, 1)
            if len(parts) == 2:
                routes.add((parts[0], parts[1]))
            else:
                routes.add(("ANY", parts[0]))
    return routes, sorted(reg_fns)


def normalize_path(raw_path):
    """Strip query params and prepend /api/v1 unless outside the /api/v1 tree."""
    path = raw_path.split("?", 1)[0].strip()
    if not (path.startswith("/git/") or path.startswith("/t/") or path.startswith("/api/v1/")):
        path = "/api/v1" + path
    return path


def load_doc_section():
    """Return (intro_text, set of (method, path), list of duplicate (method, path))."""
    text = REFERENCE_MD.read_text(encoding="utf-8")
    if SECTION_START not in text:
        raise ValueError(f"heading {SECTION_START!r} not found in {REFERENCE_MD}")
    after = text.split(SECTION_START, 1)[1]
    section = re.split(r"\n###\s+", after, maxsplit=1)[0]

    intro_lines = []
    table_lines = []
    in_table = False
    for line in section.splitlines():
        if line.startswith("|"):
            in_table = True
            table_lines.append(line)
        elif not in_table:
            intro_lines.append(line)

    routes = set()
    duplicates = []
    for line in table_lines:
        if line.startswith("| Method") or line.startswith("|---"):
            continue
        cols = [c.strip() for c in UNESCAPED_PIPE_RE.split(line)[1:-1]]
        if len(cols) < 2:
            continue
        method_col, path_col = cols[0], cols[1]
        cleaned_paths = PAREN_NOTE_RE.sub("", path_col)
        raw_paths = BACKTICK_RE.findall(cleaned_paths)
        paths = []
        base_prefix = ""
        for rp in raw_paths:
            bare = rp.split("?", 1)[0].strip()
            if paths and bare.count("/") == 1 and base_prefix:
                bare = base_prefix + bare
            elif "/" in bare[1:]:
                base_prefix = bare.rsplit("/", 1)[0]
            else:
                base_prefix = ""
            paths.append(normalize_path(bare))

        method_groups = [
            [m.strip() for m in grp.split(",") if m.strip()]
            for grp in method_col.split("/")
        ]
        pairs = []
        if len(method_groups) == len(paths):
            for methods, path in zip(method_groups, paths):
                for method in methods:
                    pairs.append((method, path))
        else:
            all_methods = [m for grp in method_groups for m in grp]
            for method in all_methods:
                for path in paths:
                    pairs.append((method, path))

        for pair in pairs:
            if pair in routes:
                duplicates.append(pair)
            routes.add(pair)

    return "\n".join(intro_lines), routes, duplicates


def main():
    go_routes, reg_fns = load_go_routes()
    intro, doc_routes, duplicates = load_doc_section()

    errors = []
    if "not tabled here" in intro.lower():
        errors.append("intro still contains 'not tabled here'")
    for fn in reg_fns:
        if fn not in intro:
            errors.append(f"intro does not name route registration function `{fn}`")

    missing = sorted(go_routes - doc_routes)
    extra = sorted(doc_routes - go_routes)
    for method, path in missing:
        errors.append(f"missing from reference.md §4.1: {method} {path}")
    for method, path in extra:
        errors.append(f"in reference.md §4.1 but not in Go server: {method} {path}")
    for method, path in sorted(set(duplicates)):
        errors.append(f"duplicate in reference.md §4.1: {method} {path}")

    if errors:
        print(f"FAIL: {len(errors)} violation(s)\n")
        for err in errors:
            print(f"  {err}")
        return 1

    print(
        f"OK: {len(go_routes)} AIHub HTTP route(s) matched across "
        f"{len(reg_fns)} registration function(s), 0 violations."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
