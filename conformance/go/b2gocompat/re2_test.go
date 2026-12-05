package b2gocompat

import (
	"regexp"
	"sort"
	"strings"
	"testing"
	"unicode"
)

// The regexp sections (packages/pf-core/src/config/go/re2.ts):
//
//   - re2_compile: regexp.Compile's error text for hand-picked and
//     randomized patterns ("" = compiles).
//   - re2_compile_limits: the same for long patterns (nesting depth,
//     expression size), written compactly.
//   - re2_match: FindStringIndex byte offsets for patterns the TS port
//     translates to a JS RegExp, each on several inputs.
//   - re2_tables: the Unicode data re2.ts embeds (unicode.SimpleFold as
//     runs, and the \p{name} tables regexp/syntax resolves); the TS test
//     checks the embedded copy equals this one.

func init() {
	register("re2_compile", func(*testing.T) any { return re2CompileVectors() })
	register("re2_match", func(*testing.T) any { return re2MatchVectors() })
	register("re2_compile_limits", func(*testing.T) any { return re2LimitVectors() })
	register("re2_tables", func(*testing.T) any { return re2Tables() })
}

type re2CompileVec struct {
	Pattern gostr `json:"pattern"`
	Error   gostr `json:"error"`
}

type re2MatchInput struct {
	In    gostr `json:"in"`
	Index []int `json:"index"`
}

type re2MatchVec struct {
	Pattern gostr           `json:"pattern"`
	Inputs  []re2MatchInput `json:"inputs"`
}

// re2CompilePatterns are the hand-picked compile cases: every error kind,
// the excerpt each one quotes, and the valid neighbours of each.
var re2CompilePatterns = []string{
	// missing / unexpected parens
	`(a`, `((a)`, `(?:a`, `(?i:a`, `(?P<n>a`, `(?<n>a`, `a(b(c)d`, `(`, `(()`, `((`, `(a|b`, `(?i)(a`,
	`)`, `a)`, `(a))`, `())`, `(?i))`, `x|)`, `a|b)`, `(?:a))`, `)(`, `()`, `(|)`, `(?:)`, `(?:|)`,
	// brackets
	`[a`, `[`, `[]`, `[^]`, `[]a`, `[^]a`, `[]a]`, `[^]a]`, `[a-`, `[a-b`, `[[:alpha:]`, `[\d`, `[a-z`, `a[b-`,
	`[]-a]`, `[-a]`, `[a-]`, `[^-a]`, `[a-a]`, `[\]]`, `[\[]`, `[[]`, `[[]]`, `[a\]`, `[\x{41}-\x{5a}]`,
	`[^\x00-\x{10FFFF}]`, `[\x00-\x{10FFFF}]`, `[^\n]`, `[[:^alpha:][:digit:]]`, `[[:word:]]`, `[[=a=]]`,
	`[[.a.]]`, `[[:alpha:]-z]`, `[a-[:alpha:]]`, `[\d-z]`, `[z-\d]`, `[a-\d]`, `[\pL-z]`, `[a-\pL]`,
	// trailing backslash
	`\`, `a\`, `[a\`, `(\`, `\Q\`, `a|\`,
	// escapes
	`\q`, `\1`, `\8`, `\9`, `\x`, `\xg`, `\x1`, `\x{`, `\x{}`, `\x{110000}`, `\x{10FFFF}`, `\x{zz}`, `\x{12`,
	`\x{0000000041}`, `\x41`, `\x4G`, `\C`, `\c`, `\e`, `\G`, `\Z`, `\R`, `\X`, `\K`, `\N`, `\h`, `\cA`, `\o{1}`,
	`\u0041`, `\U`, `[\q]`, `[\b]`, `\k<n>`, `\g1`, `\0`, `\01`, `\012`, `\0123`, `\12`, `\18`, `\7`, `\77`,
	`\777`, `\_`, `\-`, `\ `, `\.`, `\a\f\t\n\r\v`, `\y`, `\B`, `\b`, `\A`, `\z`, `\Z`, `[\a]`, `[\x{D800}]`,
	`\x{D800}`, `\x{DFFF}`, `\x{FFFD}`, `\é`, `[\é]`, `\Qa.b\E`, `\Qab`, `\Q\E`, `\Q`, `\E`, `a\Q*\E+`,
	`[\Q]\E]`, `\Q(\E)`, `\Qa\E*`, `\Qab\E*`,
	// unicode classes
	`\pL`, `\p{L}`, `\PL`, `\p{^L}`, `\P{^L}`, `\pX`, `\p{Foo}`, `\p{`, `\p{L`, `\p`, `\P`, `\p{}`, `\p{^}`,
	`\pZ`, `\p{IsGreek}`, `\p{Script=Greek}`, `\p{sc=Greek}`, `\p{Old_Italic}`, `\p{Han}`, `\p{^Greek}`,
	`\P{^Greek}`, `[\p{Foo}]`, `[\pN-z]`, `\p{greek}`, `\p{GREEK}`, `\p{letter}`, `\p{Letter}`, `\p{lu}`,
	`\p{LU}`, `\p{LC}`, `\p{lc}`, `\p{Cn}`, `\p{C}`, `\p{Assigned}`, `\p{assigned}`, `\p{ascii}`, `\p{ASCII}`,
	`\p{any}`, `\p{Any}`, `\p{Cased_Letter}`, `\p{cased letter}`, `\p{cased-letter}`, `\p{Nko}`, `\p{N_Ko}`,
	`\pl`, `\p{ Lu }`, `\p{Zzzz}`, `\p{Common}`, `\p{Inherited}`, `\p{Zinh}`, `\p{digit}`, `\p{punct}`,
	`\p{cntrl}`, `\p{Other}`, `\p{Unassigned}`, `\p{Uppercase_Letter}`, `\p{Lowercase}`, `\p{Alpha}`,
	`\p{White_Space}`, `\pN`, `\pP`, `\pS`, `\pM`, `\pC`, `\p^L`, `\p{SignWriting}`, `\p{Latin}`,
	`\p{latin}`, `\p{L}\p{M}`, `[\p{L}\P{L}]`, `[^\pL]`, `\p{é}`, `\pé`, `\p{L}}`, `\p{{L}`,
	// named captures and Perl groups
	`(?P<>a)`, `(?P<n`, `(?P<n!>a)`, `(?P<1>a)`, `(?<n>a)`, `(?'n'a)`, `(?P=n)`, `(?P>n)`, `(?<=a)`,
	`(?<!a)`, `(?=a)`, `(?!a)`, `(?>a)`, `(?#comment)`, `(?|a)`, `(?P<n>`, `(?<n`, `(?<>a)`, `(?<a b>x)`,
	`(?P<é>x)`, `(?P<name>a)(?P<name>b)`, `(?P<a_1>x)`, `(?P<_>x)`, `(?P`, `(?P<`, `(?<`, `(?P<n>)`,
	`(?P<n>a`, `(?Px)`, `(?P<a>b)(?P<c>`, `(?<1a>x)`,
	// flags
	`(?i)`, `(?i-s:a)`, `(?-)`, `(?i-)`, `(?--i)`, `(?x)`, `(?a)`, `(?)`, `(?`, `(?i`, `(?-i)`, `(?i:`,
	`(?:`, `(?^i)`, `(?U)`, `(?m-i)`, `(?i)(?-i)`, `(?ims-U:a)`, `(?i-i)`, `(?-i:a)`, `(?i-m-s)`, `(?im)`,
	`(?smiU)`, `(?i)a(?-i)b`, `(?:a)(?i)`, `(?i::a)`, `(?:?a)`, `(?i)?`, `(?i)*`, `(?:)?`, `(?é)`,
	// repetition
	`*`, `+`, `?`, `a**`, `a*+`, `a++`, `a?*`, `a*?`, `a*??`, `a{2}{3}`, `a{2}*`, `a**?`, `(*)`, `(?:*)`,
	`|*`, `^*`, `$+`, `\b*`, `a|*`, `{`, `{1}`, `x{1}`, `{,1}`, `a{,1}`, `a{1,}`, `a{1001}`, `a{1000}`,
	`a{2,1}`, `a{0}`, `a{0,0}`, `a{01}`, `a{1,01}`, `a{99999999999}`, `a{1000,}`, `a{1001,}`, `a{0,1001}`,
	`a{100000000}`, `a{2,99999999999}`, `(a{2}){1000}`, `((a{10}){10}){10}`, `((a{10}){10}){11}`,
	`(?:a{1000}){2}`, `a{1000}b{1000}`, `a{2}?{3}`, `a{2}??`, `a{2,}?`, `a{,}`, `a{1,2,3}`, `a{1`, `a{1,`,
	`a{1,2`, `a{-1}`, `a{ 1}`, `a{1 }`, `x{2}{,3}`, `a*{2}`, `a{2}+`, `(?i)*`, `()*`, `(|a)*`, `(|a)+`,
	`(?:a*)*`, `(?:a?)*`, `(?:a*)+`, `(a*)*`, `(?:\b)*`, `(?:^)*`, `(?:$)+`, `a{1000}{1}`, `(?:a{0}){1000}`,
	`(?:a{1000}){0}`, `((a{1000}){1}){1}`, `(?:(?:a{2}){2}){250}`, `(?:(?:a{2}){2}){251}`,
	`(?:x{1000})*`, `(?U)a*?`, `a{1001`, `a{1001}?`,
	// alternation and misc
	`a|`, `|a`, `||`, `a||b`, `^$`, `$^`, `.`, `.*`, `(?s).`, `\A\z`, `[a-c]|[b-d]`, `ab|ac|ad`, `abc|abd|aef`,
	`a|b|c`, `\w+@\w+\.com`, `^\s*#`, `[[:alpha:]]+`, `(?i)ß`, `(?i)k`, `x*y+z?`, `\d{3}-\d{4}`,
}

// re2InvalidUTF8Patterns hold invalid UTF-8 (written as \udcXX escapes).
var re2InvalidUTF8Patterns = []string{
	"\xff", "a\xff", "[\xff]", "\\\xff", "(?P<\xff>a)", "(?P<n\xff", "\\p{\xff}", "\\p\xff", "(?\xff)",
	"[a-\xff]", "\\x{\xff}", "\xc3", "\xe2\x82", "\xed\xa0\x80", "\xc0\x80", "\xf4\x90\x80\x80", "a\x80b",
	"\\Q\xff\\E", "(?i\xff)", "[[:\xff:]]", "\\pL\xff", "(?P<\xff", "\\x\xff", "\\x4\xff", "[\\\xff]",
	"(?<\xff>a)", "\\p{L\xff", "\\p{\xff", "a{2}\xff", "(\xff", "\xff)",
}

// re2LimitCase is a long pattern written compactly: Head, Count copies of
// Open, Mid, Count copies of Close, Tail. They probe the nesting-depth and
// size limits.
type re2LimitCase struct {
	Head  gostr `json:"head"`
	Open  gostr `json:"open"`
	Mid   gostr `json:"mid"`
	Close gostr `json:"close"`
	Count int   `json:"count"`
	Tail  gostr `json:"tail"`
	// Error is err.Error() with the whole pattern, where it appears,
	// replaced by ${pattern} ("" = compiles).
	Error gostr `json:"error"`
}

func (c re2LimitCase) pattern() string {
	return string(c.Head) + strings.Repeat(string(c.Open), c.Count) + string(c.Mid) +
		strings.Repeat(string(c.Close), c.Count) + string(c.Tail)
}

func re2LimitVectors() []re2LimitCase {
	var out []re2LimitCase
	add := func(head, open, mid, close string, count int, tail string) {
		out = append(out, re2LimitCase{Head: gostr(head), Open: gostr(open), Mid: gostr(mid), Close: gostr(close), Count: count, Tail: gostr(tail)})
	}
	for _, n := range []int{998, 999, 1000, 1001, 1002} {
		add("", "(", "a", ")", n, "")
	}
	for _, n := range []int{998, 999, 1000, 1001} {
		add("", "(?:", "a", ")", n, "")
		add("", "(?:a", "", ")", n, "")
		add("", "(a", "", ")", n, "")
		add("", "(a|b", "", ")", n, "")
		add("", "(?:a*", "", ")*", n, "")
		add("", "(?:a|", "b", ")", n, "")
		add("", "(?i:a", "", ")", n, "")
	}
	for _, n := range []int{3300, 3355, 3356, 3360} {
		add("", `a{1000}`, "", "", n, "")
		add("", `[a-z]{1000}`, "", "", n, "")
	}
	add("", `(a{1000})`, "", "", 3400, "")
	add("(?:", `(?:a{1000})`, "", "", 3300, "){1}")
	add("", `\pL{1000}`, "", "", 3400, "")
	add("", "a", "", "", 5000, "{1000}")
	add("(?:", "abcdefghij", "", "", 400, "){1000}")
	add("(?:", "abcdefghij", "", "", 300, "){1000}")
	add("", "a|", "", "", 3000, "b")
	add("", "(?:a|b)", "", "", 2000, "")
	add("", "x*", "", "", 2000, "")
	add("", "[ab]", "", "", 1500, "{1000}")
	for i := range out {
		p := out[i].pattern()
		if _, err := regexp.Compile(p); err != nil {
			out[i].Error = gostr(strings.Replace(err.Error(), p, "${pattern}", 1))
		}
	}
	return out
}

// re2RandomCompilePatterns draws patterns from the metacharacter alphabet.
func re2RandomCompilePatterns() []string {
	r := newRand(0x2e2c)
	const alpha = `()[]{}*+?|^$.\-:<>PpQEbBzAdDwWsS1,0x9iU=!'#_aZ]{`
	var out []string
	for range 700 {
		out = append(out, randString(r, alpha, 1+r.IntN(9)))
	}
	pieces := []string{`(`, `)`, `(?:`, `(?i)`, `(?P<n>`, `(?<`, `[`, `]`, `[^`, `[:alpha:]`, `[:foo:]`,
		`\p{`, `\pL`, `\p{Greek}`, `}`, `{2}`, `{2,`, `{,3}`, `{1001}`, `*`, `+`, `?`, `??`, `|`, `\`, `\Q`,
		`\E`, `\x{`, `\x4`, `a`, `-`, `z`, `^`, `$`, `.`, `\d`, `\b`, `(?s:`, `(?-`, `é`}
	for range 500 {
		var b strings.Builder
		for range 1 + r.IntN(6) {
			b.WriteString(pieces[r.IntN(len(pieces))])
		}
		out = append(out, b.String())
	}
	return out
}

func re2CompileVectors() []re2CompileVec {
	var all []string
	all = append(all, re2CompilePatterns...)
	all = append(all, re2InvalidUTF8Patterns...)
	all = append(all, re2RandomCompilePatterns()...)
	all = dedup(all)
	out := make([]re2CompileVec, 0, len(all))
	for _, p := range all {
		v := re2CompileVec{Pattern: gostr(p)}
		if _, err := regexp.Compile(p); err != nil {
			v.Error = gostr(err.Error())
		}
		out = append(out, v)
	}
	return out
}

// re2MatchCases: patterns the TS port must translate, each with inputs.
var re2MatchCases = []struct {
	p  string
	in []string
}{
	{`a`, []string{"", "a", "ba", "A", "bbb"}},
	{`abc`, []string{"abc", "xabcx", "ab", "ABC", "aabc"}},
	{`a|ab`, []string{"ab", "a", "b", "xab"}},
	{`ab|a`, []string{"ab", "a", "b", "xab"}},
	{`a*`, []string{"", "aaa", "baaa", "aab"}},
	{`a*?`, []string{"", "aaa", "baaa"}},
	{`a+?`, []string{"aaa", "baaa", "b"}},
	{`a??b`, []string{"ab", "b", "aab"}},
	{`(a|b)*c`, []string{"abc", "c", "ababx", "xxababcx"}},
	{`(?:a|b)+?c`, []string{"abc", "c", "ababcx"}},
	{`x{2,3}`, []string{"x", "xx", "xxx", "xxxx", "yxxxxx"}},
	{`x{2,3}?`, []string{"xx", "xxx", "xxxx"}},
	{`x{2,}`, []string{"x", "xx", "xxxxx"}},
	{`x{0}y`, []string{"y", "xy"}},
	{`(?:ab){2}`, []string{"abab", "ab", "xababab"}},
	{`(?U)a+`, []string{"aaa", "b"}},
	{`(?U)a+?`, []string{"aaa", "b"}},
	{`(?U)(?:ab)*`, []string{"abab", ""}},
	{`(?U:a+)a+`, []string{"aaaa"}},
	{`.`, []string{"", "\n", "a", "\na", "é"}},
	{`.+`, []string{"ab\ncd", "\n\n", "é\nx"}},
	{`(?s).+`, []string{"ab\ncd", "\n\n"}},
	{`(?s:.)x`, []string{"\nx", "ax", "x"}},
	{`^a`, []string{"a", "ba", "b\na"}},
	{`a$`, []string{"a", "ab", "a\nb", "a\n"}},
	{`(?m)^a`, []string{"a", "ba", "b\na", "b\n"}},
	{`(?m)a$`, []string{"a", "ab", "a\nb", "a\n", "ba"}},
	{`(?m)^$`, []string{"", "\n", "a\n\nb", "ab"}},
	{`(?m:^b)|^c`, []string{"a\nb", "a\nc", "c"}},
	{`\Aa`, []string{"a", "ba", "b\na"}},
	{`(?m)\Aa`, []string{"b\na", "a"}},
	{`a\z`, []string{"a", "a\n", "ba"}},
	{`(?m)a\z`, []string{"a\n", "ba"}},
	{`^$`, []string{"", "\n", "a"}},
	{`\bfoo\b`, []string{"foo", "a foo b", "foobar", "_foo", "é foo", "foo.bar"}},
	{`\Bo\B`, []string{"foo", "o", "fox"}},
	{`(?i)\bk\b`, []string{"K", "\u212a", "ak", " k "}},
	{`\w+`, []string{"héllo wörld", "__a1", "  "}},
	{`\W+`, []string{"héllo wörld", "ab"}},
	{`\d+`, []string{"a123b", "٣٤", "x"}},
	{`\D+`, []string{"12ab34", "123"}},
	{`\s+`, []string{"a \t\n\r\fb", "a\vb", "a\u00a0b", "a\u2028b"}},
	{`\S+`, []string{"  ab  ", " \v "}},
	{`[\s\d]+`, []string{"a 1 2b", "\v"}},
	{`[^\s]+`, []string{" ab ", "\v\v"}},
	{`[\S]`, []string{" ", "\v"}},
	{`[\W\d]+`, []string{"ab12!!", "é"}},
	{`(?i)hello`, []string{"HeLLo", "hello", "HELLO world", "help"}},
	{`(?i)k`, []string{"k", "K", "\u212a", "x"}},
	{`(?i)s`, []string{"S", "\u017f", "x"}},
	{`(?i)ß`, []string{"ß", "ẞ", "ss", "SS"}},
	{`(?i)σ`, []string{"Σ", "ς", "σ"}},
	{`(?i)[a-c]+`, []string{"ABCabcd", "xyz"}},
	{`(?i)[k]`, []string{"K", "\u212a"}},
	{`(?i)[^k]`, []string{"K", "\u212a", "k", "a"}},
	{`(?i)[^a-z]+`, []string{"ABC123", "\u017f\u212a1"}},
	{`(?i)\W`, []string{"\u017f", "\u212a", "!"}},
	{`(?i)[[:upper:]]+`, []string{"abcXYZ", "\u017f"}},
	{`(?i)[[:^upper:]]`, []string{"a", "A", "1", "\u212a"}},
	{`[[:^upper:]]`, []string{"A", "a"}},
	{`(?i)[[:lower:]]`, []string{"Q", "1"}},
	{`(?i)[\D]`, []string{"1", "a"}},
	{`(?i)\pL`, []string{"1a", "!"}},
	{`(?i)\p{Lu}`, []string{"a", "A", "1"}},
	{`(?i)\P{Lu}`, []string{"a", "A", "1"}},
	{`(?i)\p{Ll}`, []string{"A", "1"}},
	{`(?i)[^\p{Lu}]`, []string{"a", "A", "1"}},
	{`(?i)[\P{Lu}]`, []string{"a", "A", "1"}},
	{`(?i)\p{Greek}`, []string{"σ", "Σ", "a"}},
	{`(?i)\p{Latin}+`, []string{"abcK\u212a", "1"}},
	{`(?i)\p{ascii}`, []string{"\u212a", "\u017f", "é", "a"}},
	{`(?i)\P{ascii}`, []string{"\u212a", "\u017f", "é", "a"}},
	{`(?i)\p{Any}`, []string{"x", ""}},
	{`(?i)\p{Assigned}`, []string{"a", "\u0378"}},
	{`(?i:a)b`, []string{"Ab", "AB", "ab"}},
	{`a(?i)b|c`, []string{"aB", "C", "Ab"}},
	{`(?i)a(?-i)b`, []string{"Ab", "AB", "ab"}},
	{`(?i:a(?-i:b)c)`, []string{"AbC", "ABC"}},
	{`(a(?i)b)c`, []string{"aBc", "aBC"}},
	{`[[:alpha:]]+`, []string{"ab12cd", "123", "é"}},
	{`[[:digit:][:space:]]+`, []string{"a1 2\tb", "x"}},
	{`[[:^alpha:]]+`, []string{"ab12cd", "abc"}},
	{`[[:punct:]]+`, []string{"a!@#b", "abc"}},
	{`[[:word:]]+`, []string{"a_1-b", "--"}},
	{`[[:xdigit:]]+`, []string{"0xBEEFg", "zz"}},
	{`[[:print:]]+`, []string{"\x01ab c\x7f", "\x01"}},
	{`[[:graph:]]+`, []string{" ab c", " "}},
	{`[[:cntrl:]]`, []string{"a\x7f", "a"}},
	{`[[:blank:]]`, []string{"a\tb", "ab"}},
	{`[[:ascii:]]+`, []string{"éab", "é"}},
	{`\pL+`, []string{"123abcδ", "123"}},
	{`\PL+`, []string{"abc123", "abc"}},
	{`\p{Greek}+`, []string{"abcαβγ", "abc"}},
	{`\P{Greek}`, []string{"αb", "α"}},
	{`\p{^Greek}`, []string{"αb", "α"}},
	{`\p{Lu}`, []string{"abC", "abc"}},
	{`\p{Nd}+`, []string{"x٣4", "x"}},
	{`\p{Han}`, []string{"a中", "a"}},
	{`\p{letter}+`, []string{"12ab", "12"}},
	{`\pN\pP`, []string{"a1!", "1a"}},
	{`[\pL\d]+`, []string{"-a1-", "--"}},
	{`[^\pL\d]+`, []string{"ab--12", "ab"}},
	{`[\p{Greek}\p{Cyrillic}]+`, []string{"aαжb", "ab"}},
	{`\p{Any}`, []string{"", "x"}},
	{`\p{ascii}+`, []string{"éab", "é"}},
	{`\p{Assigned}`, []string{"\u0378a", "\u0378"}},
	{`\p{Cn}`, []string{"a\u0378", "a"}},
	{`\p{LC}+`, []string{"1aB", "1"}},
	{`\p{Zl}`, []string{"a\u2028", "a"}},
	{`(?P<year>\d{4})-(?P<mon>\d{2})`, []string{"on 2024-05-01", "24-05"}},
	{`(?<word>\w+)\s(?<1n>\w+)`, []string{"hello world", "hello"}},
	{`(?P<a>x)(?P<a>y)`, []string{"xy", "x"}},
	{`\Qa.b*c\E+`, []string{"a.b*cc", "axb*c", "a.bbc"}},
	{`\Q(?i)\E`, []string{"(?i)", "I"}},
	{`x\Q`, []string{"x"}},
	{`[a-c]|[b-d]`, []string{"d", "b", "e"}},
	{`ab|ac|ad`, []string{"ad", "ac", "ae"}},
	{`abc|abd|aef|bcx|bcy`, []string{"aef", "bcy", "abd", "abe"}},
	{`a|b|c|[d-f]|.`, []string{"z", "e", "\n"}},
	{`foo|foobar`, []string{"foobar"}},
	{`foobar|foo`, []string{"foobar"}},
	{`(?:a|ab)(?:c|bcd)(?:d*)`, []string{"abcd", "acd"}},
	{`(a+)(b+)?`, []string{"aab", "aa", "b"}},
	{`(a|)b`, []string{"ab", "b"}},
	{`(|a)?b`, []string{"ab", "b", "aab"}},
	{`(|a)??b`, []string{"ab", "b"}},
	{`(|a)?`, []string{"a", "", "b"}},
	{`(|a){0,2}`, []string{"aa", "a"}},
	{`(|a){2,3}`, []string{"aaa", "a"}},
	{`(?:a?){1,3}x`, []string{"aaax", "x", "aaaax"}},
	{`(?:a*b?){0,2}?c`, []string{"aabc", "c", "abbc"}},
	{`(?:\b){0,2}a`, []string{"a", " a"}},
	{`(?:\b)*a`, []string{"a", " a"}},
	{`(?:^)+a`, []string{"a", "ba"}},
	{`x*y+z?`, []string{"xxyyz", "yz", "xz"}},
	{`\d{3}-\d{4}`, []string{"call 555-1234 now", "55-1234"}},
	{`^\s*#`, []string{"  # comment", "x #"}},
	{`\w+@\w+\.com`, []string{"mail bob@example.com.", "bob@x.org"}},
	{`[^\x00-\x{10FFFF}]`, []string{"abc", ""}},
	{`[\x00-\x{10FFFF}]`, []string{"abc", ""}},
	{`\x{1F600}+`, []string{"a😀😀b", "a"}},
	{`[😀-😂]`, []string{"x😁", "x"}},
	{`(?i)é`, []string{"É", "é", "e"}},
	{`\x41\101\x{42}`, []string{"AAB", "AAb"}},
	{`[\a\f\t\n\r\v]+`, []string{"a\a\f\t\n\r\vb"}},
	{`a.c`, []string{"a\u00e9c", "a\nc"}},
	{`[\x{FFFD}]`, []string{"a\uFFFDb", "a\xffb", "ab"}},
	{`.`, []string{"\xff", "\xc3"}},
	{`a.b`, []string{"a\xffb", "a\xff\xfeb"}},
	{`\x{D800}|b`, []string{"\xed\xa0\x80b", "b"}},
	{`[^a]`, []string{"a\xff"}},
	{`\PL`, []string{"a\xff"}},
	{`(error|fail)(ed|ure)?:\s+(.*)$`, []string{"build failed: exit 1", "error: x\nmore", "failure:  y"}},
	{`(?i)^(warn|error)\b`, []string{"ERROR: x", "Errors", "warn"}},
	{`timeout after \d+(\.\d+)?s`, []string{"timeout after 3.5s", "timeout after s"}},
	{`(?s)begin(.*?)end`, []string{"begin a\nb end end", "beginend"}},
	{`(?m)^FAIL\s+(\S+)`, []string{"ok x\nFAIL pkg/a 0.1s", "FAILED"}},
	// V8 13.6 matched `K` case-insensitively here when the folded \p classes
	// were spelled with (?i:...) modifiers; re2.ts no longer uses them
	{`(?:[^\p{Greek}a]|s)(?s:.)((?:K){1,3}?(?i)\p{Ascii}\PL)`, []string{"\u212aa_skk\u017f.", "_sKk\u017f.", "_skſ."}},
}

// re2RandomMatchCases builds patterns from a grammar whose star/plus
// bodies cannot match empty (the TS port rejects those, see re2.ts).
func re2RandomMatchCases() []struct {
	p  string
	in []string
} {
	r := newRand(0x3a7c)
	atoms := []string{`a`, `b`, `k`, `s`, `A`, `K`, `.`, `[ab]`, `[^a]`, `[a-c]`, `\d`, `\w`, `\s`, `\W`, `\S`, `\D`,
		`[[:alpha:]]`, `[[:^alpha:]]`, `(?i:k)`, `(?i:s)`, `(?i)[^k]`, `\pL`, `\PL`, `é`, `\x{212A}`, `[\d\s]`, `(?s:.)`,
		`\n`, `(?i)\p{Lu}`, `(?i)\P{Lu}`, `(?i)[^\pL]`, `[\p{Greek}a]`, `[^\p{Greek}a]`, `(?i)[^\p{Greek}k]`,
		`(?i)[[:^upper:]]`, `(?i)[^[:lower:]0]`, `(?i)ſ`, `(?i)é`, `(?i)[a-z]`, `(?i)[^a-z]`, `(?i)\p{Ascii}`, `\P{ascii}`}
	zero := []string{`^`, `$`, `\b`, `\B`, `\A`, `\z`, `(?m:^)`, `(?m:$)`}
	var gen func(depth int, consuming bool) string
	gen = func(depth int, consuming bool) string {
		k := r.IntN(11)
		if depth > 2 {
			k = 0
		}
		switch {
		case k <= 3:
			return atoms[r.IntN(len(atoms))]
		case k == 4 && !consuming:
			return zero[r.IntN(len(zero))]
		case k == 4:
			return zero[r.IntN(len(zero))] + atoms[r.IntN(len(atoms))]
		case k == 5:
			return `(?:` + gen(depth+1, true) + `|` + gen(depth+1, true) + `)`
		case k == 6:
			q := []string{`*`, `+`, `*?`, `+?`, `{1,2}`, `{2}`, `{0,2}?`}[r.IntN(7)]
			s := `(?:` + gen(depth+1, true) + `)` + q
			if consuming {
				s += atoms[r.IntN(len(atoms))]
			}
			return s
		case k == 7:
			s := `(?:` + gen(depth+1, false) + `)` + []string{`?`, `??`, `{0,2}`}[r.IntN(3)]
			if consuming {
				s += atoms[r.IntN(len(atoms))]
			}
			return s
		case k == 8:
			return `(` + gen(depth+1, consuming) + gen(depth+1, false) + `)`
		case k == 9:
			return gen(depth+1, consuming) + `|` + gen(depth+1, consuming)
		default:
			flag := []string{`(?i)`, `(?s)`, `(?m)`, `(?U)`, `(?i:`, `(?-i:`, `(?U:`}[r.IntN(7)]
			if strings.HasSuffix(flag, ":") {
				return flag + gen(depth+1, consuming) + `)`
			}
			return `(?:` + flag + gen(depth+1, consuming) + `)`
		}
	}
	inputAlpha := []rune("aabbkKsSA\u212a\u017f \n_1é.-αΣσ")
	var out []struct {
		p  string
		in []string
	}
	for len(out) < 300 {
		p := gen(0, true) + gen(0, false)
		if _, err := regexp.Compile(p); err != nil {
			continue
		}
		var in []string
		for range 6 {
			in = append(in, randRunes(r, inputAlpha, r.IntN(8)))
		}
		out = append(out, struct {
			p  string
			in []string
		}{p, dedup(in)})
	}
	return out
}

func re2MatchVectors() []re2MatchVec {
	cases := append(re2MatchCases[:len(re2MatchCases):len(re2MatchCases)], re2RandomMatchCases()...)
	out := make([]re2MatchVec, 0, len(cases))
	for _, c := range cases {
		re := regexp.MustCompile(c.p)
		v := re2MatchVec{Pattern: gostr(c.p)}
		for _, in := range c.in {
			v.Inputs = append(v.Inputs, re2MatchInput{In: gostr(in), Index: re.FindStringIndex(in)})
		}
		out = append(out, v)
	}
	return out
}

// re2TablesDoc is the Unicode data re2.ts embeds.
type re2TablesDoc struct {
	UnicodeVersion string            `json:"unicode_version"`
	FoldRuns       []int             `json:"fold_runs"`
	Categories     []string          `json:"categories"`
	Scripts        []string          `json:"scripts"`
	Aliases        map[string]string `json:"aliases"`
	FoldCategories []string          `json:"fold_categories"`
	FoldScripts    []string          `json:"fold_scripts"`
}

// foldRuns encodes unicode.SimpleFold as runs start, count, stride, delta:
// SimpleFold(start+k*stride) = start+k*stride+delta for k < count; every
// rune outside the runs folds to itself.
func foldRuns() []int {
	var runs []int
	for c := rune(0); c <= unicode.MaxRune; c++ {
		f := unicode.SimpleFold(c)
		if f == c {
			continue
		}
		d := int(f - c)
		n := len(runs)
		if n >= 4 {
			start, count, stride, delta := runs[n-4], runs[n-3], runs[n-2], runs[n-1]
			if delta == d {
				if count == 1 && int(c)-start <= 2 {
					runs[n-3], runs[n-2] = 2, int(c)-start
					continue
				}
				if count > 1 && int(c) == start+count*stride {
					runs[n-3]++
					continue
				}
			}
		}
		runs = append(runs, int(c), 1, 1, d)
	}
	return runs
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func re2Tables() re2TablesDoc {
	return re2TablesDoc{
		UnicodeVersion: unicode.Version,
		FoldRuns:       foldRuns(),
		Categories:     sortedKeys(unicode.Categories),
		Scripts:        sortedKeys(unicode.Scripts),
		Aliases:        unicode.CategoryAliases,
		FoldCategories: sortedKeys(unicode.FoldCategory),
		FoldScripts:    sortedKeys(unicode.FoldScript),
	}
}
