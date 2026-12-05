"""pfstep.gotext and pfstep.godecode: text and typed JSON reads with the
semantics of the Go step commands the scripts took over. The tables'
expectations are Go's own answers (go1.26.10: strconv.Quote,
strings.Fields / strings.TrimSpace, path.Clean / path.Dir, verifyrun's
cleanRel, regexp.QuoteMeta, and verifyrun's capText body run at a given
limit — a throwaway program over the same inputs), hard-coded here."""

import errno
import unittest
from typing import List, Tuple

from pfstep import godecode as gd
from pfstep import gotext, units

# (s, strconv.Quote(s))
QUOTE: List[Tuple[str, str]] = [
    ('', '""'),
    ('abc', '"abc"'),
    ('a"b', '"a\\"b"'),
    ('a\\b', '"a\\\\b"'),
    ('a\nb\tc', '"a\\nb\\tc"'),
    ('\x00\x01\x1f', '"\\x00\\x01\\x1f"'),
    ('\x7f', '"\\x7f"'),
    ('\x07\x08\x0c\r\x0b', '"\\a\\b\\f\\r\\v"'),
    ('é', '"é"'),
    ('\xa0', '"\\u00a0"'),
    ('\u200b', '"\\u200b"'),
    ('\u2028', '"\\u2028"'),
    ('😀', '"😀"'),
    ('\U000e0001', '"\\U000e0001"'),
    ('\u0301', '"\u0301"'),
    ('\ufeff', '"\\ufeff"'),
    ('\U0010ffff', '"\\U0010ffff"'),
    ('\u0378', '"\\u0378"'),
    ("it's", '"it\'s"'),
    ('日本', '"日本"'),
    ('\x85', '"\\u0085"'),
    ('\x1b[0m', '"\\x1b[0m"'),
    ('tab\there', '"tab\\there"'),
]

# (s, strings.Fields(s), strings.TrimSpace(s))
SPACE: List[Tuple[str, List[str], str]] = [
    ('', [], ''),
    ('  ', [], ''),
    ('a b', ['a', 'b'], 'a b'),
    (' \ta\n b\r\n', ['a', 'b'], 'a\n b'),
    ('a\x1cb', ['a\x1cb'], 'a\x1cb'),
    ('a\x85b', ['a', 'b'], 'a\x85b'),
    ('a\xa0b', ['a', 'b'], 'a\xa0b'),
    ('a\u3000b', ['a', 'b'], 'a\u3000b'),
    ('a\u2000b', ['a', 'b'], 'a\u2000b'),
    ('\x0ba\x0b', ['a'], 'a'),
    ('a\u200bb', ['a\u200bb'], 'a\u200bb'),
    ('\u2028x\u2029', ['x'], 'x'),
    ('a\x1f', ['a\x1f'], 'a\x1f'),
    ('\ufeffa', ['\ufeffa'], '\ufeffa'),
]

# (p, path.Clean(p), path.Dir(p), cleanRel(p) of verifyrun/capsulefacts.go)
PATHS: List[Tuple[str, str, str, str]] = [
    ('', '.', '.', ''),
    ('.', '.', '.', ''),
    ('..', '..', '.', ''),
    ('/', '/', '/', ''),
    ('//', '/', '/', ''),
    ('///a', '/a', '/', ''),
    ('a//b', 'a/b', 'a', 'a/b'),
    ('a/./b', 'a/b', 'a', 'a/b'),
    ('a/../b', 'b', '.', 'b'),
    ('../a', '../a', '..', ''),
    ('a/..', '.', 'a', ''),
    ('/../a', '/a', '/', ''),
    ('./a/', 'a', 'a', 'a'),
    ('//a//b/', '/a/b', '/a/b', ''),
    ('a/b/../../..', '..', '.', ''),
    ('a/b', 'a/b', 'a', 'a/b'),
    ('a', 'a', '.', 'a'),
    ('/a', '/a', '/', ''),
    ('a/', 'a', 'a', 'a'),
    ('a//b//', 'a/b', 'a/b', 'a/b'),
    ('//a', '/a', '/', ''),
    (' a/b ', ' a/b ', ' a', 'a/b'),
    ('a/../../b', '../b', '..', ''),
    ('./', '.', '.', ''),
    ('..a/b', '..a/b', '..a', '..a/b'),
    ('a/b/..', 'a', 'a/b', 'a'),
]

# (s, limit, capText's body (verifyrun/units.go) with maxTextBytes = limit)
CAP: List[Tuple[str, int, str]] = [
    ('éééééééééé', 12, 'é …[cut]'),
    ('éééééééééé', 20, 'éééééééééé'),
    ('éééééééééé', 19, 'ééééé …[cut]'),
    ('abcdefghijklmnop', 12, 'abc …[cut]'),
    ('😀😀😀😀😀', 15, '😀 …[cut]'),
    ('😀😀😀😀😀', 14, '😀 …[cut]'),
    ('😀😀😀😀😀', 13, '😀 …[cut]'),
    ('short', 12, 'short'),
    ('abéééééééééé', 14, 'abé …[cut]'),
]

# (s, regexp.QuoteMeta(s))
QUOTE_META: List[Tuple[str, str]] = [
    ('a.b*c+d?e(f)g|h[i]j{k}l^m$n\\o', 'a\\.b\\*c\\+d\\?e\\(f\\)g\\|h\\[i\\]j\\{k\\}l\\^m\\$n\\\\o'),
    ('-/#:=_ ', '-/#:=_ '),
    ('TestX', 'TestX'),
    ('plain', 'plain'),
    ('é.', 'é\\.'),
    ('^Test$', '\\^Test\\$'),
]


class QuoteTest(unittest.TestCase):
    def test_quote_is_strconv_quote(self) -> None:
        """Mirrors Go's strconv.Quote, its answers derived from Go itself."""
        for s, want in QUOTE:
            with self.subTest(s=s):
                self.assertEqual(gotext.quote(s), want)


class SpaceTest(unittest.TestCase):
    def test_fields_and_trim_space_are_go_white_space(self) -> None:
        """Mirrors Go's strings.Fields and strings.TrimSpace (unicode.IsSpace:
        U+001C..U+001F and U+200B are no space, U+0085, U+00A0, U+2000 and
        U+3000 are), derived from Go itself."""
        for s, fields, trimmed in SPACE:
            with self.subTest(s=s):
                self.assertEqual(gotext.fields(s), fields)
                self.assertEqual(gotext.trim_space(s), trimmed)


class PathTest(unittest.TestCase):
    def test_path_clean_dir_and_clean_rel(self) -> None:
        """Mirrors Go's path.Clean and path.Dir and verifyrun's cleanRel,
        derived from Go itself."""
        for p, clean, directory, rel in PATHS:
            with self.subTest(p=p):
                self.assertEqual(gotext.path_clean(p), clean, "path.Clean")
                self.assertEqual(gotext.path_dir(p), directory, "path.Dir")
                self.assertEqual(gotext.clean_rel(p), rel, "cleanRel")


class CapTextTest(unittest.TestCase):
    def test_cap_text_cuts_on_a_rune_boundary(self) -> None:
        """Mirrors verifyrun's capText (units.go) at several limits: the cut
        on a UTF-8 rune boundary, the " …[cut]" mark counted in the limit."""
        self.assertEqual(gotext.CUT_MARK, " …[cut]")
        for s, limit, want in CAP:
            with self.subTest(s=s, limit=limit):
                got = gotext.cap_text(s, limit)
                self.assertEqual(got, want)
                self.assertLessEqual(len(got.encode("utf-8")), limit)

    def test_units_cap_text_at_max_text_bytes(self) -> None:
        """Mirrors capText's boundary at maxTextBytes (units.go): a text of
        exactly the limit is kept, one byte more is cut."""
        exact = "a" * units.MAX_TEXT_BYTES
        self.assertEqual(units.cap_text(exact), exact)
        over = exact + "b"
        want = "a" * (units.MAX_TEXT_BYTES - len(gotext.CUT_MARK.encode("utf-8"))) + gotext.CUT_MARK
        self.assertEqual(units.cap_text(over), want)
        self.assertEqual(len(units.cap_text(over).encode("utf-8")), units.MAX_TEXT_BYTES)


class QuoteMetaTest(unittest.TestCase):
    def test_quote_meta_is_regexp_quote_meta(self) -> None:
        """Mirrors Go's regexp.QuoteMeta, derived from Go itself."""
        for s, want in QUOTE_META:
            with self.subTest(s=s):
                self.assertEqual(gotext.quote_meta(s), want)


class BytesTest(unittest.TestCase):
    """Go's string bytes need not be UTF-8: trim_space, fields and quote take
    them (a conf line, a projection row) and a text's surrogate-escaped
    byte, as the merge mechanics' byte helpers did."""

    def test_a_byte_that_is_not_utf8_is_no_space_and_quoted_as_a_byte(self) -> None:
        b = b" \xc2\x85a\xff b\xe2\x80\xa0\x80\t"
        self.assertEqual(gotext.trim_space(b), b"a\xff b\xe2\x80\xa0\x80")
        self.assertEqual(gotext.fields(b), [b"a\xff", b"b\xe2\x80\xa0\x80"])
        self.assertEqual(gotext.quote(b"a\xff\xe2\x80\"\xc3\xa9"), '"a\\xff\\xe2\\x80\\"é"')
        self.assertEqual(gotext.quote(b"\xed\xa0\x80"), '"\\xed\\xa0\\x80"', "an encoded surrogate is no UTF-8")

    def test_a_lone_surrogate_of_a_text(self) -> None:
        # a surrogate-escaped byte quotes as the byte (pfstep/gostr.py said
        # "\udc80", pfstep/gotext.py "\ufffd"); any other lone surrogate
        # quotes \ufffd (pfstep/gostr.py said "\ud800", gitmerge's raised)
        self.assertEqual(gotext.quote("a\udc80\udcffb"), '"a\\x80\\xffb"')
        self.assertEqual(gotext.quote("\ud800\udfff"), '"\\ufffd\\ufffd"')
        self.assertEqual(gotext.or_text(" \ud800 ", "alt"), " \ud800 ")
        self.assertEqual(gotext.or_text(" \u3000", "alt"), "alt")

    def test_os_error_names_the_given_path(self) -> None:
        err = OSError(errno.ENOSPC, "No space left on device")
        self.assertEqual(gotext.os_error("open", err), "no space left on device")
        self.assertEqual(gotext.os_error("open", err, "/x/y"), "open /x/y: no space left on device")
        named = FileNotFoundError(errno.ENOENT, "No such file or directory", "/a")
        self.assertEqual(gotext.os_error("remove", named, "/b"), "remove /b: no such file or directory")




class GoTextTest(unittest.TestCase):
    def test_space_is_gos(self) -> None:
        # Python's strip() also takes U+001C..U+001F; Go's TrimSpace does not
        self.assertEqual(gotext.trim_space("\x1c a\u2028 \x85"), "\x1c a")
        self.assertEqual(gotext.fields(" a\tb\x1fc  \u3000d "), ["a", "b\x1fc", "d"])
        self.assertEqual(gotext.fields(""), [])

    def test_quote_is_strconv_quote(self) -> None:
        self.assertEqual(gotext.quote('a"b\\c'), '"a\\"b\\\\c"')
        self.assertEqual(gotext.quote("\x01\n\t\x7f"), '"\\x01\\n\\t\\x7f"')
        self.assertEqual(gotext.quote("é☺"), '"é☺"')
        self.assertEqual(gotext.quote("\u2028\U000e0001"), '"\\u2028\\U000e0001"')
        self.assertEqual(gotext.quote_list(["docs/**", "*.md"]), '["docs/**" "*.md"]')

    def test_clip_text_counts_bytes_on_a_character_boundary(self) -> None:
        self.assertEqual(gotext.clip_text("a" * 256), "a" * 256)
        self.assertEqual(gotext.clip_text("a" * 257), "a" * 256 + "...(truncated)")
        # é is two bytes: 128 of them are exactly 256
        self.assertEqual(gotext.clip_text("é" * 128), "é" * 128)
        self.assertEqual(gotext.clip_text("a" + "é" * 128), "a" + "é" * 127 + "...(truncated)")

    def test_clip_runes_and_lists(self) -> None:
        self.assertEqual(gotext.clip_runes("éééé", 4), "éééé")
        self.assertEqual(gotext.clip_runes("ééééé", 4), "éééé" + gotext.TRUNCATED_RUNES)
        self.assertEqual(gotext.clip_list(["a", "b", "c"], 2), ["a", "b", "(+1 more)"])
        self.assertEqual(gotext.short("0123456789abcdef"), "0123456789ab")

    def test_path_is_gos(self) -> None:
        self.assertEqual(gotext.path_clean("//a/../b/./c/"), "/b/c")
        self.assertEqual(gotext.path_clean(""), ".")
        self.assertEqual(gotext.path_clean("../a/.."), "..")
        self.assertEqual(gotext.path_base("a/b/"), "b")
        self.assertEqual(gotext.path_base(""), ".")
        self.assertEqual(gotext.path_dir("a"), ".")
        self.assertEqual(gotext.path_dir("a/b/c"), "a/b")
        self.assertEqual(gotext.path_ext("a.b/c"), "")
        self.assertEqual(gotext.path_ext("a/b.tar.gz"), ".gz")

    def test_case(self) -> None:
        self.assertEqual(gotext.to_lower("TOUCHED FİLES"), "touched files")
        self.assertTrue(gotext.equal_fold("READ", "read"))
        self.assertTrue(gotext.equal_fold("ſ", "s"))  # Go's simple folding
        self.assertFalse(gotext.equal_fold("ﬁ", "fi"))  # casefold() would expand it

    def test_shell_join_and_os_error(self) -> None:
        self.assertEqual(gotext.shell_join(["go", "test", "./...", "-run", "^Test(A|B)$", "it's"]),
                         "go test ./... -run '^Test(A|B)$' 'it'\\''s'")
        err = FileNotFoundError(errno.ENOENT, "No such file or directory", "/x/y")
        self.assertEqual(gotext.os_error("open", err), "open /x/y: no such file or directory")


class GoDecodeTest(unittest.TestCase):
    SPEC = gd.Struct({"id": gd.STR, "n": gd.INT, "ok": gd.BOOL, "tags": gd.List(gd.STR), "run": gd.Ptr(gd.Struct({"argv": gd.List(gd.STR)}))})

    def test_zero_values_and_null(self) -> None:
        v, err = gd.decode({"id": None, "tags": None}, self.SPEC)
        self.assertIsNone(err)
        self.assertEqual(v, {"id": "", "n": 0, "ok": False, "tags": None, "run": None})

    def test_keys_match_ignoring_ascii_case(self) -> None:
        v, err = gd.decode({"ID": "a", "Run": {"ARGV": ["x"]}, "other": 1}, self.SPEC)
        self.assertIsNone(err)
        self.assertEqual((v["id"], v["run"]), ("a", {"argv": ["x"]}))

    def test_a_wrong_type_is_an_error_and_the_rest_is_read(self) -> None:
        v, err = gd.decode({"id": 7, "n": 2, "tags": ["a", 3, "b"]}, self.SPEC)
        self.assertIsNotNone(err)
        self.assertEqual((v["id"], v["n"], v["tags"]), ("", 2, ["a", "", "b"]))
        for bad in (1.0, 1e3, True, "1"):
            _, err = gd.decode({"n": bad}, self.SPEC)
            self.assertIsNotNone(err, bad)
        _, err = gd.decode([1], self.SPEC)
        self.assertIsNotNone(err)


if __name__ == "__main__":
    unittest.main()
