#!/usr/bin/env python3
"""test-literals.py --root WORKTREE: the Chinese words test:local asserts are still in the product source (the local
gate's Q.local-literals). test:local (apps/client package.json: the two local Kiri smokes) needs the release's
dependencies and runs only in the gate's G8 and the release's verify; a product wording change it pins is red here in
seconds instead.

The files are the ones apps/client's test:local script runs (node test/<file>). In each, every assert.match(…, /regex/)
whose regex holds a Chinese character is cut into fragments: at the regex's own syntax (anchors, classes, groups,
quantifiers, alternation; escapes are unescaped), then at numbers and versions (test data such as 2048). Every
fragment with two or more Chinese characters must occur in the product source (apps/client/src, apps/workstation and
packages/*/src without their tests; .ts .tsx .js .mjs .html; whitespace collapsed). A message the product builds from
parts goes in COMPOSED below: the fragment, then the parts the source must hold, with where it is built.
Prints one line per checked fragment (PASS/FAIL file:line), then a summary; exit 1 when any fragment is missing."""
import os
import re
import sys

# fragment → the parts the source must hold (where it is built), as ui-literals.py's COMPOSED
COMPOSED = {
    # apps/client/src/shared/workstation-copy.ts removeNoSwitch: `没能切换到${TERM.local}，「${name}」没有移除：${reason}`
    # (「远程」 is the test's host name, the reason is the start's own refusal, 无法启动本机…)
    '没能切换到本机，「远程」没有移除：无法启动本机': ['没能切换到', '」没有移除：', '无法启动本机'],
}
CJK = re.compile(r'[㐀-鿿豈-﫿]')
SOURCE_EXT = ('.ts', '.tsx', '.js', '.mjs', '.html')
SKIP_DIRS = {'node_modules', 'test', 'tests', 'out', 'dist', '.cache', 'test-results', 'release', 'vectors'}


def corpus(root):
    parts = []
    tops = [os.path.join(root, 'apps', 'client', 'src'), os.path.join(root, 'apps', 'workstation')]
    packages = os.path.join(root, 'packages')
    tops += [os.path.join(packages, p, 'src') for p in sorted(os.listdir(packages))] if os.path.isdir(packages) else []
    for top in tops:
        for base, dirs, files in os.walk(top):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
            for name in sorted(files):
                if name.endswith(SOURCE_EXT) and '.test.' not in name:
                    with open(os.path.join(base, name), encoding='utf8', errors='replace') as f:
                        parts.append(f.read())
    return re.sub(r'\s+', ' ', '\n'.join(parts))


def local_files(root):
    client = os.path.join(root, 'apps', 'client')
    with open(os.path.join(client, 'package.json'), encoding='utf8') as f:
        script = re.search(r'"test:local"\s*:\s*"([^"]*)"', f.read())
    return [os.path.join(client, name) for name in re.findall(r'node\s+(\S+\.m?js)', script.group(1))] if script else []


def regexes(path):
    """(line, regex source) of every assert.match(…, /…/) in path."""
    found = []
    with open(path, encoding='utf8') as f:
        for number, line in enumerate(f, 1):
            for m in re.finditer(r'assert\.match\(.*?,\s*/((?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\[\n])+)/[a-z]*\)', line):
                found.append((number, m.group(1)))
    return found


def fragments(source):
    """The literal pieces of a regex source: cut at its syntax, unescaped, then cut at numbers and versions."""
    pieces, current, i = [], '', 0
    while i < len(source):
        c = source[i]
        if c == '\\' and i + 1 < len(source):
            nxt = source[i + 1]
            if nxt in 'dDwWsSbBnrt' or nxt.isdigit():
                pieces.append(current); current = ''
            else:
                current += nxt
            i += 2
            continue
        if c == '[':
            pieces.append(current); current = ''
            j = i + 1
            while j < len(source) and source[j] != ']':
                j += 2 if source[j] == '\\' else 1
            i = j + 1
            continue
        if c in '^$.*+?()|{}':
            pieces.append(current); current = ''
            if c == '{':
                while i < len(source) and source[i] != '}':
                    i += 1
            i += 1
            continue
        current += c
        i += 1
    pieces.append(current)
    out = []
    for piece in pieces:
        for part in re.split(r'[0-9][0-9A-Za-z.\-]*', piece):
            part = part.strip(' \t-–—:：,，')
            if len(CJK.findall(part)) >= 2:
                out.append(part)
    return out


def main(argv):
    if len(argv) != 3 or argv[1] != '--root':
        print(__doc__, file=sys.stderr)
        return 2
    root = argv[2]
    text = corpus(root)
    files = local_files(root)
    if not files:
        print(f'FAIL no test:local files in {root}/apps/client/package.json')
        return 1
    checked = missing = 0
    for path in files:
        rel = os.path.relpath(path, root)
        for line, source in regexes(path):
            if not CJK.search(source):
                continue
            # a composed message is checked whole first: its parts stand in for its fragments
            whole = re.sub(r'\\(.)', r'\1', source).lstrip('^')
            if whole in COMPOSED:
                parts = COMPOSED[whole]
                for part in parts:
                    checked += 1
                    ok = re.sub(r'\s+', ' ', part) in text
                    missing += not ok
                    print(f'{"PASS" if ok else "FAIL"} {rel}:{line} 「{part}」（组合文案的一段：{whole}）')
                continue
            for fragment in fragments(source):
                checked += 1
                ok = re.sub(r'\s+', ' ', fragment) in text
                missing += not ok
                print(f'{"PASS" if ok else "FAIL"} {rel}:{line} 「{fragment}」' + ('' if ok else f'（/{source}/ 不在产品源码里）'))
    print(f'test:local literals: {checked - missing}/{checked} fragments found in the product source ({len(files)} files)')
    return 1 if missing or not checked else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
