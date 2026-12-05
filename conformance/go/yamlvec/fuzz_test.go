package yamlvec

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestYAMLFuzzRecords is the Go side of the differential fuzz (skipped
// unless PF_YAML_FUZZ_IN and PF_YAML_FUZZ_OUT are set): it writes, for
// each base64 input line of PF_YAML_FUZZ_IN, the record yaml.v3 makes of
// it (class "fuzz", name = the line index) to PF_YAML_FUZZ_OUT. With
// PF_YAML_FUZZ_GEN=<n> it first generates n inputs into PF_YAML_FUZZ_IN
// (seed PF_YAML_FUZZ_SEED, default 1). An input yaml.v3 takes longer than
// 20s on is left out (and logged). With PF_YAML_FUZZ_TYPED=1 the output
// also carries, per input, the typed vector of Unmarshal into tAll
// (typed_test.go) under "typed".
func TestYAMLFuzzRecords(t *testing.T) {
	inPath, outPath := os.Getenv("PF_YAML_FUZZ_IN"), os.Getenv("PF_YAML_FUZZ_OUT")
	if inPath == "" || outPath == "" {
		t.Skip("PF_YAML_FUZZ_IN / PF_YAML_FUZZ_OUT not set")
	}
	if g := os.Getenv("PF_YAML_FUZZ_GEN"); g != "" {
		n, err := strconv.Atoi(g)
		if err != nil {
			t.Fatal(err)
		}
		seed := uint64(1)
		if s := os.Getenv("PF_YAML_FUZZ_SEED"); s != "" {
			if seed, err = strconv.ParseUint(s, 10, 64); err != nil {
				t.Fatal(err)
			}
		}
		var buf bytes.Buffer
		for _, in := range generateFuzz(n, seed) {
			buf.WriteString(base64.StdEncoding.EncodeToString(in))
			buf.WriteByte('\n')
		}
		if err := os.WriteFile(inPath, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	f, err := os.Open(inPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 64<<20)
	var lines, typedLines [][]byte
	withTyped := os.Getenv("PF_YAML_FUZZ_TYPED") == "1"
	if withTyped {
		typedLines = [][]byte{}
	}
	for i := 0; sc.Scan(); i++ {
		in, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sc.Text()))
		if err != nil {
			t.Fatalf("line %d: %v", i, err)
		}
		done := make(chan record, 1)
		go func() { done <- compute(in) }()
		select {
		case r := <-done:
			r.Class, r.Name = "fuzz", strconv.Itoa(i)
			lines = append(lines, encodeRecord(r))
			if withTyped {
				typedLines = append(typedLines, encodeTyped(typedCase[tAll]("tAll", string(in), false)))
			}
		case <-time.After(20 * time.Second):
			t.Logf("line %d: yaml.v3 did not finish in 20s; skipped", i)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outPath, writeRecords(lines, typedLines), 0o644); err != nil {
		t.Fatal(err)
	}
}

// generateFuzz is n inputs: even indexes random structural YAML, odd ones
// heavy mutations (1-8, sometimes after splicing two inputs) of the corpus.
func generateFuzz(n int, seed uint64) [][]byte {
	r := newRNG(seed*0x9e3779b97f4a7c15 + 1)
	var bases [][]byte
	for _, in := range append(handCorpus(), repoCorpus()...) {
		if len(in.in) > 0 && len(in.in) <= 64<<10 {
			bases = append(bases, in.in)
		}
	}
	out := make([][]byte, 0, n)
	for i := 0; i < n; i++ {
		if i%2 == 0 {
			g := &gen{r: r}
			out = append(out, g.stream())
			continue
		}
		b := window(r, bases[r.intn(len(bases))], 400)
		if r.intn(4) == 0 {
			o := window(r, bases[r.intn(len(bases))], 200)
			cut, cut2 := r.intn(len(b)+1), r.intn(len(o)+1)
			b = append(append([]byte(nil), b[:cut]...), o[cut2:]...)
		}
		out = append(out, mutate(r, b, 1+r.intn(8)))
	}
	return out
}

// gen writes random structural YAML.
type gen struct {
	r       *rng
	b       strings.Builder
	anchors []string
	nl      string
}

var (
	genWords   = []string{"a", "b", "key", "name", "contract", "x y", "<<", "true", "no", "~", "null", "1", "0x1F", "-0b11", "0o17", "017", "1_000", "1e3", ".5", ".inf", "-.Inf", ".nan", "2001-12-14", "2001-12-14T21:59:43Z", "2001-12-14 21:59:43.10", "18446744073709551615", "9223372036854775808", "-9223372036854775809", "1.5", "é", "😀", "a:b", "a#b", "-x", "?x", ":x", "", "y", "On", "8", "0.0", "-0"}
	genRisky   = []string{"@x", "`x", "%x", "!x", "&", "*", "|x", ">x", "x: y", "- x", "[x", "{x", "x]", "x}", "#x", "'x", "\"x"}
	genTags    = []string{"!!str", "!!int", "!!float", "!!bool", "!!null", "!!binary", "!!timestamp", "!!seq", "!!map", "!foo", "!", "!<tag:yaml.org,2002:str>", "!<tag:x:y>", "!e!t", "!!merge"}
	genEscapes = []string{"\\n", "\\t", "\\\\", "\\\"", "\\x41", "\\u00e9", "\\U0001F600", "\\0", "\\ ", "\\N", "\\_", "\\L", "\\P", "\\e"}
	genBadEsc  = []string{"\\q", "\\x4", "\\ud800", "\\U00110000", "\\"}
	genComment = []string{"# c", "#", "# ü", "#x"}
)

func (g *gen) w(s string) { g.b.WriteString(s) }

// word is a scalar text; now and then one that breaks the YAML.
func (g *gen) word() string {
	if g.r.intn(25) == 0 {
		return g.r.pick(genRisky)
	}
	return g.r.pick(genWords)
}

// esc is a double-quoted escape; now and then an invalid one.
func (g *gen) esc() string {
	if g.r.intn(20) == 0 {
		return g.r.pick(genBadEsc)
	}
	return g.r.pick(genEscapes)
}

func (g *gen) newline() { g.w(g.nl) }

func (g *gen) stream() []byte {
	g.nl = "\n"
	switch g.r.intn(10) {
	case 0:
		g.nl = "\r\n"
	case 1:
		if g.r.intn(4) == 0 {
			g.nl = "\r"
		}
	}
	if g.r.intn(20) == 0 {
		g.w("\ufeff")
	}
	docs := 1 + g.r.intn(3)
	for d := 0; d < docs; d++ {
		g.anchors = nil
		if g.r.intn(6) == 0 {
			g.w(g.r.pick([]string{"%YAML 1.1", "%YAML 1.1", "%YAML 1.1", "%YAML 1.2", "%TAG !e! tag:example.com,2000:", "%TAG ! !local-", "%TAG !! tag:x:"}))
			g.newline()
		}
		explicit := d > 0 || g.r.intn(3) == 0
		inline := false
		if explicit {
			g.w("---")
			if g.r.intn(4) == 0 {
				g.w(" ")
				g.scalar(0, false)
				inline = true
			}
			g.newline()
		}
		if !inline {
			g.comments(0)
			g.node(0, 0, false)
			g.newline()
		}
		g.comments(0)
		if g.r.intn(4) == 0 {
			g.w("...")
			g.newline()
		}
	}
	return []byte(g.b.String())
}

func (g *gen) indent(n int) {
	if g.r.intn(40) == 0 {
		g.w("\t")
		return
	}
	g.w(strings.Repeat(" ", n))
}

func (g *gen) comments(ind int) {
	for g.r.intn(5) == 0 {
		g.indent(ind)
		g.w(g.r.pick(genComment))
		g.newline()
		if g.r.intn(3) == 0 {
			g.newline()
		}
	}
}

func (g *gen) props(flow bool) {
	if g.r.intn(6) == 0 {
		a := fmt.Sprintf("a%d", g.r.intn(4))
		g.anchors = append(g.anchors, a)
		g.w("&" + a + " ")
	}
	if g.r.intn(7) == 0 {
		g.w(g.r.pick(genTags) + " ")
	}
}

// node writes a node at indentation ind; inline means the cursor is after
// "key: " or "- " on the current line.
func (g *gen) node(ind, depth int, inline bool) {
	if len(g.anchors) > 0 && g.r.intn(8) == 0 {
		g.w("*" + g.anchors[g.r.intn(len(g.anchors))])
		return
	}
	k := g.r.intn(10)
	if depth > 4 {
		k = 0
	}
	switch {
	case k < 4:
		g.props(false)
		g.scalar(ind, true)
	case k < 6:
		g.props(false)
		g.flow(depth)
	case k < 8:
		if inline {
			if g.r.intn(3) == 0 {
				g.props(false)
			}
			g.newline()
		}
		g.blockMap(ind+g.step(), depth, inline)
	default:
		if inline {
			g.newline()
		}
		g.blockSeq(ind+g.step(), depth)
	}
}

func (g *gen) step() int {
	switch g.r.intn(8) {
	case 0:
		return 0
	case 1:
		return 1
	case 2:
		return 4
	case 3:
		return 3
	}
	return 2
}

func (g *gen) blockMap(ind, depth int, inline bool) {
	n := 1 + g.r.intn(4)
	for i := 0; i < n; i++ {
		g.comments(ind)
		g.indent(ind)
		if g.r.intn(12) == 0 {
			g.w("? ")
			g.scalar(ind, false)
			g.newline()
			g.indent(ind)
			g.w(":")
		} else {
			g.props(false)
			g.scalar(ind, false)
			g.w(":")
		}
		if g.r.intn(8) == 0 {
			g.newline()
			continue
		}
		g.w(g.r.pick([]string{" ", " ", " ", "  ", "\t"}))
		g.node(ind, depth+1, true)
		if g.r.intn(6) == 0 {
			g.w(" " + g.r.pick(genComment))
		}
		g.newline()
	}
}

func (g *gen) blockSeq(ind, depth int) {
	n := 1 + g.r.intn(4)
	for i := 0; i < n; i++ {
		g.comments(ind)
		g.indent(ind)
		g.w("-")
		if g.r.intn(10) == 0 {
			g.newline()
			continue
		}
		g.w(g.r.pick([]string{" ", " ", " ", "  ", "\t"}))
		g.node(ind, depth+1, true)
		if g.r.intn(6) == 0 {
			g.w(" " + g.r.pick(genComment))
		}
		g.newline()
	}
}

func (g *gen) flow(depth int) {
	open, close := "[", "]"
	isMap := g.r.intn(2) == 0
	if isMap {
		open, close = "{", "}"
	}
	g.w(open)
	n := g.r.intn(4)
	for i := 0; i < n; i++ {
		if i > 0 {
			g.w(g.r.pick([]string{", ", ",", " ,", ",\n  ", ", # c\n "}))
		}
		if depth > 6 || g.r.intn(3) > 0 {
			g.props(true)
			g.flowScalar()
		} else {
			g.flow(depth + 1)
		}
		if isMap || g.r.intn(5) == 0 {
			if g.r.intn(5) > 0 {
				g.w(g.r.pick([]string{": ", ":", " : "}))
				if g.r.intn(3) == 0 {
					g.flow(depth + 1)
				} else {
					g.flowScalar()
				}
			}
		}
	}
	if g.r.intn(8) == 0 {
		g.w(",")
	}
	if g.r.intn(30) > 0 {
		g.w(close)
	}
}

func (g *gen) flowScalar() {
	switch g.r.intn(4) {
	case 0:
		g.w("'" + strings.ReplaceAll(g.word(), "'", "''") + "'")
	case 1:
		g.w("\"" + g.word() + g.esc() + "\"")
	default:
		w := g.word()
		if w == "" {
			w = "e"
		}
		g.w(w)
	}
}

// scalar writes a scalar; block scalars only when allowBlock (a value
// position at the end of a line).
func (g *gen) scalar(ind int, allowBlock bool) {
	k := g.r.intn(12)
	switch {
	case k < 6:
		w := g.word()
		if w == "" {
			w = "z"
		}
		g.w(w)
		if allowBlock && g.r.intn(10) == 0 {
			g.newline()
			g.indent(ind + 2)
			g.w(g.word() + "z")
		}
	case k < 8:
		g.w("'" + strings.ReplaceAll(g.word(), "'", "''"))
		if g.r.intn(5) == 0 {
			g.newline()
			g.indent(ind + 1)
			g.w("more")
		}
		g.w("'")
	case k < 10:
		g.w("\"" + g.word() + g.esc())
		if g.r.intn(5) == 0 {
			g.w("\\")
			g.newline()
			g.indent(ind + 1)
			g.w("more")
		}
		g.w("\"")
	default:
		if !allowBlock {
			g.w("plain")
			return
		}
		g.w(g.r.pick([]string{"|", ">", "|-", "|+", ">-", ">+", "|2", ">1-", "|0"}))
		if g.r.intn(5) == 0 {
			g.w(" # c")
		}
		g.newline()
		lines := 1 + g.r.intn(4)
		for i := 0; i < lines; i++ {
			if g.r.intn(5) == 0 {
				g.newline()
				continue
			}
			g.indent(ind + 2 + g.r.intn(2))
			g.w(g.word() + " text")
			if i < lines-1 {
				g.newline()
			}
		}
	}
}
