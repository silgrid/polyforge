#!/usr/bin/env python3
"""The UI words the page smokes look for, checked against the client's source before the freeze (RELFLOW C; dev.27 lost
two release cycles to ui-check names renamed in the product: 「主机版本 X」 → 「Bundle 版本 X」, 「当前版本」 → 「Bundle 版本」).

  python3 -I ui-literals.py --root CLIENT_SRC SMOKE.mjs...   every fragment found in CLIENT_SRC: exit 0; else each missing
                                                            one with its file:line, exit 1
  python3 -I ui-literals.py --list SMOKE.mjs...              the fragments, one per line

Literals: the accessible names and texts the smokes ask Playwright for: name: '…', hasText: '…', getByLabel/getByText/
getByTitle('…'), plain or template (`…${x}…`); regular expressions are skipped. A literal is cut into fragments at each
${…}, at the smoke's own data (the seeded session, file and workspace, typed commands, versions, counts), and every
fragment of 2+ characters must occur in the client source (*.ts, *.tsx, *.js, *.mjs, *.css, *.html; whitespace
collapsed) as a whole string or text node or a whole piece of one (bounded()); with { exact: false } anywhere. Data that are not product words go in DATA below, words the page assembles in COMPOSED, with why.
"""
import os
import re
import sys

# The smoke's own data and environment, never product words: the seeded session's prompt and reply and its file
# (the smoke seed ui-check.mjs expects), the workspace the dialog makes, what the terminal test types, the station's HOME.
DATA = ['冒烟提问', '冒烟回答', 'smoke-file.md', '# 冒烟文件', '文件标签里的内容。', 'smoke-ws', '/workspace/smoke-ws',
        'SECOND_TAB', 'SECOND_', 'PWD=', '/var/lib/polyforge/station/home', 'npmmirror']
# Words the page builds from parts: the literal → the parts the source must hold (where it is built, so a renamed part
# still fails here). No general splitting: it would accept a renamed 「主机版本」 as 「主机」 + 「版本」.
COMPOSED = {
    # shared/bundle-update-reasons.ts updateRefusal: `${subject}未更新：${refusals[reason]}`
    '主机未更新：更新频道的版本刚刚变化，请重新检查更新。': ['未更新：', '更新频道的版本刚刚变化，请重新检查更新。'],
    # renderer/settings/SettingsModels.tsx: `子代理、后台任务 · ${state}`, extensionStates.pending
    '子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）': ['子代理、后台任务 ·', '尚未检测（第一个 Pi 会话启动时检测）'],
}
VARIABLE = re.compile(r'\$\{[^}]*\}|\d+\.\d+\.\d+(?:-dev\.\d+)?|\d+')
LITERAL = re.compile(r"""(?:\bname|\bhasText)\s*:\s*(?P<q>['`])(?P<s>(?:\\.|(?!(?P=q)).)*)(?P=q)"""
                     r"""|\.(?:getByLabel|getByText|getByTitle)\(\s*(?P<q2>['`])(?P<s2>(?:\\.|(?!(?P=q2)).)*)(?P=q2)""")


ASSIGNED = re.compile(r"""\bconst (?P<v>[A-Za-z_$][\w$]*) = (?P<q>['`])(?P<s>(?:\\.|(?!(?P=q)).)*)(?P=q);""")


def literals(path):
    """(line, text, partial): partial when the call says { exact: false } (a piece of a longer text). A constant used as
    name: X or hasText: X counts as a literal too (a template like `旧版镜像（${seed}）` held in a constant)."""
    src = open(path, encoding='utf8').read().split('\n')
    used = set(re.findall(r'(?:\bname|\bhasText)\s*:\s*([A-Za-z_$][\w$]*)\b', '\n'.join(src)))
    for n, line in enumerate(src, 1):
        for m in LITERAL.finditer(line):
            text = m.group('s') if m.group('s') is not None else m.group('s2')
            yield n, text.replace("\\'", "'").replace('\\\\', '\\'), 'exact: false' in line[m.end():m.end() + 40]
        for m in ASSIGNED.finditer(line):
            if m.group('v') in used:
                yield n, m.group('s'), False


def fragments(text):
    if text in COMPOSED:
        yield from COMPOSED[text]
        return
    for d in sorted(DATA, key=len, reverse=True):
        text = text.replace(d, '\0')
    for part in VARIABLE.sub('\0', text).split('\0'):
        part = ' '.join(part.split())
        if len(part.strip()) >= 2:
            yield part


def bounded(frag):
    """FRAG as a whole string or text node, or a whole piece of one: a quote, backtick, '>' or '}' (an interpolation or JSX
    expression ends) before it and a quote, backtick, '<', '{' or '$' after it (one blank allowed). Inside a longer
    sentence or a comment it does not count: 「当前版本」 in 「…并不比当前版本新…」 is no dialog title."""
    return re.compile(r"""['"`>}] ?""" + re.escape(frag) + r""" ?['"`<{$]""")


def corpus(root):
    chunks = []
    for d, _, files in os.walk(root):
        for f in files:
            if f.endswith(('.ts', '.tsx', '.js', '.mjs', '.css', '.html')):
                with open(os.path.join(d, f), encoding='utf8', errors='replace') as fh:
                    chunks.append(' '.join(fh.read().split()))
    return '\n'.join(chunks)


def main(argv):
    if argv[:1] == ['--list']:
        for path in argv[1:]:
            for _, text, _ in literals(path):
                for frag in fragments(text):
                    print(frag)
        return 0
    if argv[:1] != ['--root'] or len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    src = corpus(argv[1])
    missing, total = [], 0
    for path in argv[2:]:
        for n, text, partial in literals(path):
            for frag in fragments(text):
                total += 1
                if not (frag in src if partial else bounded(frag).search(src)):
                    missing.append(f'{os.path.basename(path)}:{n}: 「{frag}」（字面量 {text!r}）')
    for line in missing:
        print(f'FAIL 客户端源码里没有 {line}')
    print(f'ui literals: {total - len(missing)}/{total} fragments found in {argv[1]}')
    return 1 if missing else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
