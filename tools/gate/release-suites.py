#!/usr/bin/env python3
"""release-suites.py --root WORKTREE [--table TSV] [--list]: every test the release runs is in the inventory (the local
gate's Q.release-suites): a suite only a release runs turns red only on release day, so each one names the gate group
that also runs it or what only a release has.

Entries are read from the release kit (read only): tools/release/precheck.sh, lib/verify-items.sh, VERIFY_ITEMS (in
lib/verify-items.sh, else lib/common.sh) and every lib/steps/*.sh. Comment lines are
skipped. An entry is
  verify:<name>                  each of VERIFY_ITEMS (the core verification's checks)
  tools/release/lib/<path>       a $LIB/smoke/…, $LIB/gates/… reference, or $LIB/<name> whose name is test-ish
  apps/<path>                    a $P/<path> (the frozen product tree) whose name is test-ish
  <path>                         any other token that names a test-ish script (relative to where the step runs it:
                                 ./test-install-workstation.sh in apps/workstation, workstation/kiri/*.test.mjs in apps/)
  npm:<script>                   an `npm run test…` / `npm test` invocation
Test-ish: the path (directories included) holds test, smoke, e2e, check, verify, audit, scan, literals or envelopes, or
is run.sh / browser.sh / real.ts / docker-install.ts under an e2e, smoke, migx or ssh directory.

The inventory (release-suites.tsv beside this script, tab-separated, # comments) has one row per entry: entry, kind (step: read
from the kit, checked both ways; nested: a test a step's script runs in turn, checked only to exist), the release
steps that run it, the gate that also runs it (a group and its trigger, Q, or release-only) and why. FAIL: an entry
the kit has and the inventory lacks (a new suite: say where it is gated or why only the release can run it), a step
row the kit no longer has (stale), a path entry whose file or glob is gone. Exit 1 on any FAIL; --list prints the
entries read from the kit."""
import glob
import os
import re
import sys

TESTISH = re.compile(r'(test|smoke|e2e|check|verify|audit|scan|literals|envelopes)', re.I)
E2E_RUNNERS = re.compile(r'(^|/)(e2e|smoke|migx|ssh)/(.*/)?(run\.sh|browser\.sh|real\.ts|docker-install\.ts)$')
TOKEN = re.compile(r'''(\$\{?(?:P|LIB|VM_KIT)\}?/[A-Za-z0-9_./*{}-]+|(?<![\w$/-])(?:\./)?[A-Za-z0-9_][A-Za-z0-9_./*-]*\.(?:sh|mjs|py|ts|tsx))''')
# what is not an invocation: a trailing comment, a message (note/say/die/echo/printf …), a check's input globs
# (verify-items.sh: `inputs GLOB… &&`, and the upper-case arrays of globs they are built from)
TRAILING_COMMENT = re.compile(r'\s#\s.*$')
MESSAGE = re.compile(r'\b(note|say|die|echo|printf|warn)\s+["\'].*$')
INPUTS = re.compile(r'\binputs\b.*?(&&|$)')
LABEL = re.compile(r"\b(?:check|gate\s+\d+)\s+'[^']*'|\s-i?(?:name|path)\s+'[^']*'")
ARRAY_START = re.compile(r'^\s*[A-Z][A-Z0-9_]*=\(')
NPM = re.compile(r'\bnpm (?:run (test[\w:-]*)|(test))\b')


def testish(path):
    return bool(TESTISH.search(path)) or bool(E2E_RUNNERS.search(path))


def norm(token):
    token = token.rstrip('.,;:)"\'}')
    m = re.match(r'\$\{?P\}?/(.*)$', token)
    if m:
        return f'apps/{m.group(1)}' if testish(m.group(1)) else None
    m = re.match(r'\$\{?VM_KIT\}?/(.*)$', token)
    if m:
        return f'tools/release/vm/{m.group(1)}' if testish(m.group(1)) else None
    m = re.match(r'\$\{?LIB\}?/(.*)$', token)
    if m:
        rest = m.group(1)
        if rest.startswith(('smoke/', 'gates/')) or testish(rest):
            return f'tools/release/lib/{rest}'
        return None
    if token.startswith('./'):
        token = token[2:]
    return token if testish(token) else None


def kit_entries(root):
    kit = os.path.join(root, 'tools', 'release')
    files = [os.path.join(kit, 'precheck.sh'), os.path.join(kit, 'lib', 'verify-items.sh')]
    files += sorted(glob.glob(os.path.join(kit, 'lib', 'steps', '*.sh')))
    found = {}
    for path in files:
        rel = os.path.relpath(path, root)
        step = os.path.basename(path)[:-3] if '/steps/' in path else os.path.basename(path)
        in_array = False
        with open(path, encoding='utf8') as f:
            for line in f:
                if line.lstrip().startswith('#'):
                    continue
                if in_array or ARRAY_START.match(line):
                    in_array = not line.rstrip().endswith(')')
                    continue
                line = LABEL.sub(' ', INPUTS.sub('', MESSAGE.sub('', TRAILING_COMMENT.sub('', line))))
                for tok in TOKEN.findall(line):
                    entry = norm(tok)
                    if entry:
                        found.setdefault(entry, set()).add(step)
                for m in NPM.finditer(line):
                    found.setdefault(f'npm:{m.group(1) or m.group(2)}', set()).add(step)
    # VERIFY_ITEMS: the first of these files that defines it (verify-items.sh, sourced by common.sh); none defining
    # it leaves every verify: row stale
    m = None
    for name in ('verify-items.sh', 'common.sh'):
        path = os.path.join(kit, 'lib', name)
        if not m and os.path.exists(path):
            with open(path, encoding='utf8') as f:
                m = re.search(r'^VERIFY_ITEMS=\(([^)]*)\)', f.read(), re.M)
    for name in (m.group(1).split() if m else []):
        found.setdefault(f'verify:{name}', set()).add('verify')
    return found


def read_table(path):
    rows = {}
    with open(path, encoding='utf8') as f:
        for number, line in enumerate(f, 1):
            if not line.strip() or line.startswith('#'):
                continue
            cells = line.rstrip('\n').split('\t')
            if len(cells) != 5 or cells[1] not in ('step', 'nested'):
                raise SystemExit(f'{path}:{number}: want 5 tab-separated cells, kind step or nested: {line.rstrip()}')
            if cells[0] in rows:
                raise SystemExit(f'{path}:{number}: {cells[0]} listed twice')
            rows[cells[0]] = (cells[1], number)
    return rows


def exists(root, entry):
    if entry.startswith(('verify:', 'npm:')):
        return True
    for base in ('', 'apps'):
        pattern = os.path.join(root, base, entry)
        if glob.glob(pattern) or os.path.exists(pattern):
            return True
    # a bare name (./test-install-workstation.sh, run where the step cds): somewhere under apps/ or tools/release/
    if '/' not in entry:
        return any(glob.glob(os.path.join(root, top, '**', entry), recursive=True) for top in ('apps', 'tools/release'))
    return False


def main(argv):
    args = argv[1:]
    if '--root' not in args:
        print(__doc__, file=sys.stderr)
        return 2
    root = args[args.index('--root') + 1]
    here = os.path.dirname(os.path.abspath(__file__))
    table = args[args.index('--table') + 1] if '--table' in args else os.path.join(here, 'release-suites.tsv')
    found = kit_entries(root)
    if '--list' in args:
        for entry in sorted(found):
            print(f'{entry}\t{",".join(sorted(found[entry]))}')
        return 0
    rows = read_table(table)
    bad = 0
    for entry in sorted(found):
        if entry not in rows:
            bad += 1
            print(f'FAIL new: {entry} (run by {",".join(sorted(found[entry]))}) is not in {os.path.basename(table)}: '
                  'add its row — the gate that runs it, or why only the release can')
    for entry, (kind, number) in sorted(rows.items()):
        if kind == 'step' and entry not in found:
            bad += 1
            print(f'FAIL stale: {os.path.basename(table)}:{number} {entry} is no longer read from the release kit')
        if not exists(root, entry):
            bad += 1
            print(f'FAIL gone: {os.path.basename(table)}:{number} {entry} names no file in the tree')
    steps = sum(1 for kind, _ in rows.values() if kind == 'step')
    print(f'release suites: {len(found)} entries in the kit, {steps} step rows and {len(rows) - steps} nested rows in '
          f'{os.path.basename(table)}, {bad} problems')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
