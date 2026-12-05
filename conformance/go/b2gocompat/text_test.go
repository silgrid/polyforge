package b2gocompat

import (
	"encoding/hex"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"unicode"
)

// The text sections (packages/pf-core/src/config/go/text.ts):
// text_quote = strconv.Quote, text_trim_space = strings.TrimSpace,
// text_to_lower = strings.ToLower, text_bytes = Go byte strings (hex) and
// their lossless JSON form; text_space / text_print are the [lo, hi] code
// point ranges where unicode.IsSpace / strconv.IsPrint hold, and
// text_lower_map the [r, unicode.ToLower(r)] pairs where the rune changes.

func init() {
	register("text_quote", func(*testing.T) any { return textPairs(strconv.Quote) })
	register("text_trim_space", func(*testing.T) any { return textPairs(strings.TrimSpace) })
	register("text_to_lower", func(*testing.T) any { return textPairs(strings.ToLower) })
	register("text_bytes", func(*testing.T) any { return textBytes() })
	register("text_space", func(*testing.T) any { return runeRanges(unicode.IsSpace) })
	register("text_print", func(*testing.T) any { return runeRanges(strconv.IsPrint) })
	register("text_lower_map", func(*testing.T) any { return lowerMap() })
}

type textVec struct {
	In  gostr `json:"in"`
	Out gostr `json:"out"`
}

type bytesVec struct {
	Hex string `json:"hex"`
	Str gostr  `json:"str"`
}

// invalidUTF8 are byte strings utf8.DecodeRune rejects in part or whole.
var invalidUTF8 = []string{
	"\x80", "\xbf", "a\x80b", "\xc0\x80", "\xc1\xbf", "\xc2", "\xc2\x41", "\xe0\x80\x80", "\xe0\x9f\xbf", "\xe0\xa0",
	"\xe1\x80", "\xed\xa0\x80", "\xed\xbf\xbf", "\xed\x9f\xbf", "\xef\xbf", "\xf0\x80\x80\x80", "\xf0\x8f\xbf\xbf",
	"\xf0\x90\x80", "\xf0\x90", "\xf4\x8f\xbf\xbf", "\xf4\x90\x80\x80", "\xf5\x80\x80\x80", "\xf8\x88\x80\x80\x80",
	"\xfe", "\xff", "\xff\xfe", "a\xffb\xfec", "\xe2\x82", "\xe2\x82\xac", "\xe2\x82\xac\x80", "\xf0\x9f\x98", "\xf0\x9f\x98\x80",
	"\xc2\x85", "\x85", "\xc2\xa0", "\xa0", "\xef\xbb\xbf", "\xef\xbf\xbd", "\xed\x80\x80",
}

var textInputs = []string{
	"", " ", "a", "A", "Hello, World", "  x  ", "\t\n\v\f\r x \t\n\v\f\r", "\u0085x\u0085", "\u00a0x\u00a0", "\ufeffx\ufeff",
	"\u2000x\u200a\u2028\u2029\u202f\u205f\u3000", "\u180ex\u180e", "\u200bx\u200b", "\u1680x\u1680", "\x00", "\x01\x07\x08\x0c\x1b\x1f\x7f",
	"\"quoted\" \\back\\", "'", "`", "\u00ad", "\u00a1\u00ff", "\u0100\u017f", "\u0300", "\u00e9", "\u2028", "\ufffd",
	"\ue000", "\U000f0000", "\U0010ffff", "\U0001f600", "\U0001d400", "\U000e0001", "\U000e0100", "\u2060", "\u061c",
	"\u0378", "\uffff", "\U0001ffff", "\u00c0\u00c9\u00ce\u00d5\u00dc", "\u03a3\u0391\u03a3", "\u038c\u03a3\u039f\u03a3",
	"\u0130I", "\u0131i", "\u01c5\u01c4\u01c6", "\u1e9e\u00df", "\u2126", "\u212a", "\u212b", "\ufb00", "\u13a0", "\uab70",
	"\u24b6", "\U00010400", "\U0001e900", "\uff21\uff22\uff23", "\u2160\u2161", "\u1f08", "\u1f88", "\u01f1",
	"Stra\u00dfe", "MiXeD 123 \u00c4\u00d6\u00dc", "\u03f4", "\u1fbc", "\u0345", "\u2c2f", "\ua7c0", "\ua7d0",
	"\U00010570", "\U0001e921", "\u10a0", "\u1c90", "\ua7c4", "\u0049\u0307",
	// assigned after Unicode 15.0: Go 1.26 escapes them and keeps their case
	"\u1c89\u0897\ua7cb\ua7dc", "\U0001fae9\U0002ebf0\U00010d50\U00016ea0", "x\u0c5c\u2427y",
}

func textInputsAll() []string {
	in := append([]string{}, textInputs...)
	in = append(in, invalidUTF8...)
	for _, s := range invalidUTF8 {
		in = append(in, " "+s+" ", "A"+s+"Z", "\u0085"+s+"\u3000")
	}
	r := newRand(12)
	alpha := []rune(" \t\n\u0085\u00a0\u3000\u2028aAzZ\u00c0\u0130\u03a3\u0400\ufffd\u00ad\x00\x7f\"\\\U0001f600\u2126")
	for range 300 {
		in = append(in, randRunes(r, alpha, r.IntN(8)))
	}
	for range 200 {
		in = append(in, randString(r, " aA\t\x80\xbf\xc2\xc3\xe0\xed\xf0\xf4\xff\xa0\x85\x9f\x90", r.IntN(8)))
	}
	return dedup(in)
}

func textPairs(f func(string) string) []textVec {
	var out []textVec
	for _, s := range textInputsAll() {
		out = append(out, textVec{In: gostr(s), Out: gostr(f(s))})
	}
	return out
}

func textBytes() []bytesVec {
	in := append([]string{}, invalidUTF8...)
	in = append(in, "", "plain", "\u00e9", "\u00a0", "\U0010ffff", "\x00\x7f", "\xc2\x80\xdf\xbf\xe0\xa0\x80\xef\xbf\xbf\xf0\x90\x80\x80")
	r := newRand(13)
	for range 300 {
		b := make([]byte, r.IntN(10))
		for i := range b {
			b[i] = byte(r.IntN(256))
		}
		in = append(in, string(b))
	}
	var out []bytesVec
	for _, s := range dedup(in) {
		out = append(out, bytesVec{Hex: hex.EncodeToString([]byte(s)), Str: gostr(s)})
	}
	return out
}

func runeRanges(f func(rune) bool) [][2]int {
	var out [][2]int
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !f(r) {
			continue
		}
		if n := len(out); n > 0 && out[n-1][1] == int(r)-1 {
			out[n-1][1] = int(r)
		} else {
			out = append(out, [2]int{int(r), int(r)})
		}
	}
	return out
}

func lowerMap() [][2]int {
	var out [][2]int
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if l := unicode.ToLower(r); l != r {
			out = append(out, [2]int{int(r), int(l)})
		}
	}
	return out
}

// unicodeTSPath is the TS table file text.ts imports.
var unicodeTSPath = filepath.Join("..", "..", "..", "packages", "pf-core", "src", "config", "go", "unicode-go.ts")

// lowerRuns packs lowerMap as runs start, count, stride, delta: for k <
// count, start+k*stride lowers to itself plus delta.
func lowerRuns() []int {
	var runs []int
	pairs := lowerMap()
	for i := 0; i < len(pairs); {
		start, delta := pairs[i][0], pairs[i][1]-pairs[i][0]
		count, stride := 1, 1
		if i+1 < len(pairs) && pairs[i+1][1]-pairs[i+1][0] == delta {
			stride = pairs[i+1][0] - start
		}
		for i+count < len(pairs) && pairs[i+count][0] == start+count*stride && pairs[i+count][1]-pairs[i+count][0] == delta {
			count++
		}
		runs = append(runs, start, count, stride, delta)
		i += count
	}
	return runs
}

// unicodeGoTS renders the TS table file.
func unicodeGoTS() []byte {
	var b strings.Builder
	b.WriteString(`// Code generated by conformance/go/b2gocompat; DO NOT EDIT.
// Regenerate: ` + regen + `.
//
// Go's Unicode answers (unicode.Version ` + unicode.Version + `) that text.ts must give
// byte for byte whatever Unicode version the JS engine carries:
// strconv.IsPrint decides what strconv.Quote prints rather than escapes,
// and unicode.ToLower is strings.ToLower's per-rune mapping.

/** strconv.IsPrint as sorted inclusive code point ranges, flattened: lo0, hi0, lo1, hi1, … */
export const GO_PRINT_RANGES: readonly number[] = [
`)
	var flat []int
	for _, r := range runeRanges(strconv.IsPrint) {
		flat = append(flat, r[0], r[1])
	}
	writeHexList(&b, flat)
	b.WriteString(`];

/** unicode.ToLower as runs start, count, stride, delta: for k < count, start + k*stride lowers to itself + delta. */
export const GO_LOWER_RUNS: readonly number[] = [
`)
	writeHexList(&b, lowerRuns())
	b.WriteString("];\n")
	return []byte(b.String())
}

// writeHexList writes numbers as TS literals, wrapped near 110 columns.
func writeHexList(b *strings.Builder, list []int) {
	line := " "
	for _, n := range list {
		lit := fmt.Sprintf("0x%x", n)
		if n < 0 {
			lit = fmt.Sprintf("-0x%x", -n)
		}
		if len(line)+len(lit)+2 > 110 {
			b.WriteString(strings.TrimRight(line, " ") + "\n")
			line = " "
		}
		line += " " + lit + ","
	}
	if line != " " {
		b.WriteString(strings.TrimRight(line, " ") + "\n")
	}
}
