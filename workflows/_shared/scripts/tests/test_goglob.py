"""pfstep.goglob: Go's path.Match (its own test table) and filepath.Glob
(go1.26.10's answers over a tree of the same shape), the micro_path=
grammar built on path.Match (``*`` never crosses ``/``, ``**`` whole
segments), the scope engine's shell-case glob read the way RE2 reads the
expression the Go side built, and the test-file classifier."""

import os
import tempfile
import unittest
from typing import List, Optional, Tuple

from pfstep import goglob

# Go's src/path/match_test.go matchTests: (pattern, name, match, bad pattern)
PATH_MATCH: List[Tuple[str, str, bool, bool]] = [
    ("abc", "abc", True, False),
    ("*", "abc", True, False),
    ("*c", "abc", True, False),
    ("a*", "a", True, False),
    ("a*", "abc", True, False),
    ("a*", "ab/c", False, False),
    ("a*/b", "abc/b", True, False),
    ("a*/b", "a/c/b", False, False),
    ("a*b*c*d*e*/f", "axbxcxdxe/f", True, False),
    ("a*b*c*d*e*/f", "axbxcxdxexxx/f", True, False),
    ("a*b*c*d*e*/f", "axbxcxdxe/xxx/f", False, False),
    ("a*b*c*d*e*/f", "axbxcxdxexxx/fff", False, False),
    ("a*b?c*x", "abxbbxdbxebxczzx", True, False),
    ("a*b?c*x", "abxbbxdbxebxczzy", False, False),
    ("ab[c]", "abc", True, False),
    ("ab[b-d]", "abc", True, False),
    ("ab[e-g]", "abc", False, False),
    ("ab[^c]", "abc", False, False),
    ("ab[^b-d]", "abc", False, False),
    ("ab[^e-g]", "abc", True, False),
    ("a\\*b", "a*b", True, False),
    ("a\\*b", "ab", False, False),
    ("a?b", "a☺b", True, False),
    ("a[^a]b", "a☺b", True, False),
    ("a???b", "a☺b", False, False),
    ("a[^a][^a][^a]b", "a☺b", False, False),
    ("[a-ζ]*", "α", True, False),
    ("*[a-ζ]", "A", False, False),
    ("a?b", "a/b", False, False),
    ("a*b", "a/b", False, False),
    ("[\\]a]", "]", True, False),
    ("[\\-]", "-", True, False),
    ("[x\\-]", "x", True, False),
    ("[x\\-]", "-", True, False),
    ("[x\\-]", "z", False, False),
    ("[\\-x]", "x", True, False),
    ("[\\-x]", "-", True, False),
    ("[\\-x]", "a", False, False),
    ("[]a]", "]", False, True),
    ("[-]", "-", False, True),
    ("[x-]", "x", False, True),
    ("[x-]", "-", False, True),
    ("[x-]", "z", False, True),
    ("[-x]", "x", False, True),
    ("[-x]", "-", False, True),
    ("[-x]", "a", False, True),
    ("\\", "a", False, True),
    ("[a-b-c]", "a", False, True),
    ("[", "a", False, True),
    ("[^", "a", False, True),
    ("[^bc", "a", False, True),
    ("a[", "a", False, True),
    ("a[", "ab", False, True),
    ("a[", "x", False, True),
    ("a/b[", "x", False, True),
    ("*x", "xxx", True, False),
    # more of go1.26.10's own answers (a throwaway program over the same inputs)
    ('[]a]', 'a', False, True),
    ('a\\', 'a', False, True),
    ('*\\', 'a', False, True),
    ('a*', '', False, False),
    ('', '', True, False),
    ('', 'a', False, False),
    ('*', '', True, False),
    ('*', '.hidden', True, False),
    ('.*', '.hidden', True, False),
    ('*.go', 'dir/x.go', False, False),
    ('*/*.go', 'dir/x.go', True, False),
    ('[!a]', 'b', False, False),
    ('[!a]', '!', True, False),
    ('x[^/]y', 'x/y', False, False),
    ('x[/]y', 'x/y', True, False),
    ('*a[', 'ba', False, True),
    ('x*[', 'y', False, True),
    ('[a-c]x[', 'bx', False, True),
    ('a*b*', 'a/b', False, False),
    ('a?', 'a', False, False),
    ('\\a', 'a', True, False),
    ('[\\a]', 'a', True, False),
    ('[a-]x', 'ax', False, True),
    ('*[', 'x', False, True),
    ('[]', 'a', False, True),
    ('[^]', 'a', False, True),
    ('a*?', 'ab', True, False),
    ('*.xml', 'r.xml', True, False),
    ('out/*.xml', 'out/r.xml', True, False),
    ('[0-9]*', '7z', True, False),
    ('[^0-9]*', '7z', False, False),
]


# filepath.Glob(<root>/<pattern>) over the tree GLOB_TREE builds:
# (pattern, ErrBadPattern, the matches with the root as <root>)
GLOB: List[Tuple[str, bool, List[str]]] = [
    ('*', False, ['<root>/.hidden', '<root>/a.go', '<root>/b.go', '<root>/c.txt', '<root>/dangling', '<root>/s3.go', '<root>/sub', '<root>/sub2']),
    ('*.go', False, ['<root>/a.go', '<root>/b.go', '<root>/s3.go']),
    ('*/*.go', False, ['<root>/sub/.y.go', '<root>/sub/x.go', '<root>/sub2/z.go']),
    ('s*/*.go', False, ['<root>/sub/.y.go', '<root>/sub/x.go', '<root>/sub2/z.go']),
    ('a.go', False, ['<root>/a.go']),
    ('nope.go', False, []),
    ('dangling', False, ['<root>/dangling']),
    ('sub', False, ['<root>/sub']),
    ('nomatch*', False, []),
    ('[', True, []),
    ('sub/[', True, []),
    ('*/[', True, []),
    ('./*.go', False, ['<root>/a.go', '<root>/b.go', '<root>/s3.go']),
    ('sub/./*.go', False, ['<root>/sub/.y.go', '<root>/sub/x.go']),
    ('sub//*.go', False, ['<root>/sub/.y.go', '<root>/sub/x.go']),
    ('s*//*.go', False, []),
    ('sub/', False, ['<root>/sub/']),
    ('sub/*', False, ['<root>/sub/.y.go', '<root>/sub/b.txt', '<root>/sub/x.go']),
    ('?.go', False, ['<root>/a.go', '<root>/b.go']),
    ('[ab].go', False, ['<root>/a.go', '<root>/b.go']),
    ('c.txt/*', False, []),
]

GLOB_TREE = (".hidden", "a.go", "b.go", "c.txt", "sub/x.go", "sub/.y.go", "sub/b.txt", "sub2/z.go", "s3.go")


def _path_match(pattern: str, name: str) -> Tuple[bool, bool]:
    try:
        return goglob.path_match(pattern, name), False
    except goglob.BadPattern:
        return False, True


class PathMatchTest(unittest.TestCase):
    def test_go_table(self) -> None:
        for pattern, name, match, bad in PATH_MATCH:
            self.assertEqual(_path_match(pattern, name), (match, bad), (pattern, name))


    def test_bad_pattern_is_a_value_error_naming_the_syntax_error(self) -> None:
        """Mirrors Go's path.ErrBadPattern ("syntax error in pattern")."""
        with self.assertRaises(ValueError) as cm:
            goglob.path_match("[", "a")
        self.assertEqual(str(cm.exception), "syntax error in pattern")

    def test_a_byte_that_is_not_utf8_is_matched_as_go_matches_it(self) -> None:
        # a name or pattern from bytes that are not UTF-8 (surrogateescape)
        # is matched as Go matches those bytes: one in a class is a bad
        # pattern, a literal one may match a rune's last byte
        self.assertEqual(_path_match("[\udc80]", "a"), (False, True))
        self.assertEqual(_path_match("*\udc80", "ab\U0001f600"), (True, False))
        self.assertEqual(_path_match("?", "\udcff"), (True, False))


class GlobTest(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self._td.name)
        for rel in GLOB_TREE:
            p = os.path.join(self.root, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w", encoding="utf-8"):
                pass
        os.symlink(os.path.join(self.root, "gone"), os.path.join(self.root, "dangling"))

    def tearDown(self) -> None:
        self._td.cleanup()

    def test_glob_is_go_filepath_glob(self) -> None:
        """Mirrors Go's filepath.Glob, its answers derived from Go itself:
        dotfiles match ``*``, each directory's names sorted, a pattern
        without a meta character answered by its existence (a dangling
        symlink exists), a malformed pattern an error."""
        for pattern, bad, want in GLOB:
            with self.subTest(pattern):
                if bad:
                    with self.assertRaises(goglob.BadPattern):
                        goglob.glob(self.root + "/" + pattern)
                    continue
                got = goglob.glob(self.root + "/" + pattern)
                self.assertEqual([g.replace(self.root, "<root>", 1) for g in got], want)

    def test_a_class_byte_that_is_not_utf8_is_a_bad_pattern(self) -> None:
        # Go's answer; the str-level copy junit.py globbed with answered []
        for pattern in ("[\udc80]", "sub/[\udc80]"):
            with self.subTest(pattern=ascii(pattern)), self.assertRaises(goglob.BadPattern):
                goglob.glob(self.root + "/" + pattern)


class MicroGlobTest(unittest.TestCase):
    # the micro lane's table (driver/fast_lane_test.go's TestMicroGlobMatch)
    CASES = [
        ("docs/**", "docs/a.md", True),
        ("docs/**", "docs/x/y/z.md", True),
        ("docs/*", "docs/a.md", True),
        ("docs/*", "docs/x/a.md", False),  # * never crosses /
        ("docs/*.md", "docs/a.txt", False),
        ("**/*.md", "a.md", True),  # ** is zero or more segments
        ("**/*.md", "x/y/a.md", True),
        ("lib/**/en.json", "lib/en.json", True),
        ("lib/**/en.json", "lib/i18n/v2/en.json", True),
        ("README.md", "README.md", True),  # no wildcard = exact
        ("README.md", "docs/README.md", False),
        ("Docs/**", "docs/a.md", False),  # case-sensitive
        ("docs/**", "docsx/a.md", False),
        ("docs/[", "docs/[", False),  # a malformed pattern matches nothing
        ("docs/?.md", "docs/a.md", True),
        ("docs/?", "docs/ab", False),
        ("**", "a/b/c", True),
        ("a/**/b", "a/b", True),
    ]

    def test_table(self) -> None:
        for pattern, path, want in self.CASES:
            self.assertEqual(goglob.micro_glob_match(pattern, path), want, (pattern, path))

    def test_not_fnmatch(self) -> None:
        # fnmatch's * would cross / and its [!x] negates; path.Match's does neither
        self.assertFalse(goglob.micro_glob_match("docs/*", "docs/a/b.md"))
        self.assertFalse(goglob.micro_glob_match("[!a]", "b"))
        self.assertTrue(goglob.micro_glob_match("[!a]", "!"))
        self.assertTrue(goglob.micro_glob_match("[^a]", "b"))


class CaseMatchTest(unittest.TestCase):
    # facts' CarriesGlobMatch table (driver/w403_develop_e2e_carries_test.go)
    CASES = [
        ("lib/panel*", "lib/panel.ts", True),
        ("lib/*", "lib/a/b.ts", True),  # * crosses /
        ("lib/?.ts", "lib/a.ts", True),
        ("lib/[ab].ts", "lib/b.ts", True),
        ("lib/[!ab].ts", "lib/a.ts", False),
        ("lib/panel*", "web/lib/panel.ts", False),
        ("app.go", "app.go", True),
        ("app.go", "xapp.go", False),
        ("a\\*b", "a*b", True),
        ("a\\*b", "axb", False),
        ("[", "[", True),  # no closing ]: a literal
        ("a.b", "axb", False),
    ]

    def test_table(self) -> None:
        for glob, path, want in self.CASES:
            self.assertEqual(goglob.case_match(glob, path), want, (glob, path))

    def test_end_of_text_is_not_before_a_final_newline(self) -> None:
        # RE2's $ is the end of the text; Python's $ also matches before a final \n
        self.assertFalse(goglob.case_match("a", "a\n"))
        self.assertFalse(goglob.case_match("*.md", "x.md\n"))

    def test_a_glob_byte_above_ascii_stands_for_its_code_point(self) -> None:
        # the Go side quoted each byte as string(byte): a UTF-8 glob never
        # matches the same UTF-8 path outside a class
        self.assertFalse(goglob.case_match("é", "é"))
        self.assertTrue(goglob.case_match("é", "Ã©"))
        self.assertTrue(goglob.case_match("[é]", "é"))

    def test_classes_as_re2_reads_them(self) -> None:
        # a POSIX class eats the class's closing ]: what follows is still
        # the class, and without a later ] RE2 refuses the expression
        self.assertFalse(goglob.case_match("x[[:digit:]]", "x7]"))
        self.assertFalse(goglob.case_match("x[[:digit:]]", "x7"))
        self.assertTrue(goglob.case_match("[[:alpha:]][ab]", "]"))
        self.assertTrue(goglob.case_match("[[:alpha:]][ab]", "q"))
        self.assertFalse(goglob.case_match("[[:nope:]]", "a"))  # an invalid class: RE2 refuses
        self.assertFalse(goglob.case_match("[b-a]", "a"))  # an invalid range
        self.assertTrue(goglob.test_glob_match("[\\d]", "7"))  # the classifier passes \d through
        self.assertFalse(goglob.test_glob_match("[\\s]", "\v"))  # RE2's \s has no vertical tab
        self.assertTrue(goglob.case_match("[!a]", "\n"))  # a negated class takes a newline


class TestFileTest(unittest.TestCase):
    def test_classifier(self) -> None:
        cases: List[Tuple[str, Optional[List[str]], bool]] = [
            ("a/b_test.go", None, True),
            ("src/x.test.ts", None, True),
            ("src/x.spec.js", None, True),
            ("tests/test_x.py", None, True),
            ("pkg/y_test.py", None, True),
            ("test/fixture.json", None, True),
            ("a/tests/b.txt", None, True),
            ("a/b.go", None, False),
            ("src/x.ts", None, False),
            ("README.md", None, False),
            ("spec/a.js", ["spec/**"], True),
            ("deep/spec/a.js", ["spec/*"], False),
            ("x/a.snap", ["*.snap"], True),  # against the base name too
            ("./a_test.go", None, True),
        ]
        for p, globs, want in cases:
            self.assertEqual(goglob.is_test_file(p, globs or []), want, p)


if __name__ == "__main__":
    unittest.main()
