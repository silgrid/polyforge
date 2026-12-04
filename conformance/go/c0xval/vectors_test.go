package c0xval

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// vecPath is the pinned vector file (the test runs in conformance/go/c0xval).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "c0-flag-vectors.json")

const regen = "PF_WRITE_C0_VECTORS=1 go test ./conformance/go/c0xval (from the repository root)"

// The custom values of internal/polyforge/cli/cli.go (optString,
// stringList, kvList), copied: the TS kernel exports the same three.
type optString struct {
	val string
	set bool
}

func (o *optString) String() string { return o.val }
func (o *optString) Set(s string) error {
	o.val, o.set = s, true
	return nil
}

type stringList []string

func (l *stringList) String() string { return strings.Join(*l, ",") }
func (l *stringList) Set(s string) error {
	*l = append(*l, s)
	return nil
}

type kvPair struct{ Key, Value string }
type kvList []kvPair

func (l *kvList) String() string {
	parts := make([]string, len(*l))
	for i, kv := range *l {
		parts[i] = kv.Key + "=" + kv.Value
	}
	return strings.Join(parts, ",")
}
func (l *kvList) Set(s string) error {
	eq := strings.IndexByte(s, '=')
	if eq <= 0 {
		return fmt.Errorf("expected key=value, got %q", s)
	}
	*l = append(*l, kvPair{Key: s[:eq], Value: s[eq+1:]})
	return nil
}

// Def is one flag definition of a vector set.
type Def struct {
	Kind  string `json:"kind"` // bool string int int64 duration optString stringList kvList
	Name  string `json:"name"`
	Def   string `json:"def"` // the default as Go source text: "true", "x", "5", "90s"
	Usage string `json:"usage"`
}

// Set is one flag set: its name and definitions.
type Set struct {
	Name string `json:"name"`
	Defs []Def  `json:"defs"`
}

// Case is one parse of a set: argv, and the outcome.
type Case struct {
	Set  string   `json:"set"`
	Mode string   `json:"mode"` // "parse" (FlagSet.Parse) | "command" (cli.go parseCommandArgs)
	Argv []string `json:"argv"`
	// outcome
	Err    *string           `json:"err"`  // the error's text (nil = none)
	Help   bool              `json:"help"` // errors.Is(err, flag.ErrHelp)
	Output string            `json:"output"`
	Rest   []string          `json:"rest"`   // fs.Args() (parse) or the positionals (command)
	Values map[string]string `json:"values"` // every flag's String() after the parse
	Set_   []string          `json:"visited"`
}

// File is the vector file.
type File struct {
	Note      string            `json:"note"`
	Sets      []Set             `json:"sets"`
	Defaults  map[string]string `json:"defaults"` // set name → PrintDefaults output
	Cases     []Case            `json:"cases"`
	Quote     [][2]string       `json:"quote"`     // strconv.Quote(in) = out
	Durations [][2]string       `json:"durations"` // time.ParseDuration(in).String() = out, "error" when it fails
}

var sets = []Set{
	{Name: "pf verb", Defs: []Def{
		{"bool", "json", "false", "machine-readable output (server JSON as-is)"},
		{"bool", "x", "false", "one-letter bool"},
		{"bool", "on", "true", "a bool defaulting to true"},
		{"string", "config", "", "config file (default ~/.config/polyforge/cli.toml)"},
		{"string", "data-dir", "/var/lib/polyforge/aihub", "AIHub data directory"},
		{"string", "quoted", "a \"b\"\tc", "a default needing %q"},
		{"string", "s", "", "a `NAME` from the usage"},
		{"int", "limit", "50", "max items"},
		{"int", "n", "0", "a number"},
		{"int64", "after", "0", "sequence cursor"},
		{"duration", "timeout", "0", "how long"},
		{"duration", "every", "60s", "cadence\nsecond line of the usage"},
		{"optString", "goal", "", "new goal"},
		{"stringList", "label", "", "label (repeatable)"},
		{"kvList", "attr", "", "key=value (repeatable)"},
	}},
	{Name: "pf cancel", Defs: nil},
	{Name: "pf", Defs: []Def{
		{"bool", "json", "false", "machine-readable output (server JSON as-is)"},
		{"string", "config", "", "config file (default ~/.config/polyforge/cli.toml)"},
		{"bool", "version", "false", "print version and exit"},
	}},
}

func define(fs *flag.FlagSet, s Set) {
	for _, d := range s.Defs {
		switch d.Kind {
		case "bool":
			fs.Bool(d.Name, d.Def == "true", d.Usage)
		case "string":
			fs.String(d.Name, d.Def, d.Usage)
		case "int":
			var n int
			fmt.Sscan(d.Def, &n)
			fs.Int(d.Name, n, d.Usage)
		case "int64":
			var n int64
			fmt.Sscan(d.Def, &n)
			fs.Int64(d.Name, n, d.Usage)
		case "duration":
			v, err := time.ParseDuration(d.Def)
			if err != nil {
				panic(err)
			}
			fs.Duration(d.Name, v, d.Usage)
		case "optString":
			fs.Var(&optString{}, d.Name, d.Usage)
		case "stringList":
			fs.Var(&stringList{}, d.Name, d.Usage)
		case "kvList":
			fs.Var(&kvList{}, d.Name, d.Usage)
		default:
			panic(d.Kind)
		}
	}
}

// parseCommandArgs is cli.go's (internal/polyforge/cli/cli.go:438), copied.
func parseCommandArgs(fs *flag.FlagSet, args []string) ([]string, error) {
	has := false
	fs.VisitAll(func(*flag.Flag) { has = true })
	if !has {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		return fs.Args(), nil
	}
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		rest := fs.Args()
		switch {
		case len(rest) == 0:
			return pos, nil
		case len(rest) == len(args):
			pos = append(pos, rest[0])
			args = rest[1:]
		default:
			args = rest
		}
	}
}

var argvs = map[string][][]string{
	"pf verb": {
		{}, {"a"}, {"-x"}, {"--x"}, {"-x=true"}, {"-x=false"}, {"-x=0"}, {"-x=T"}, {"-x", "false"}, {"-x=maybe"}, {"-x="},
		{"-on=false", "rest"}, {"--json", "--config", "c.toml", "a", "b"}, {"-config=a=b"}, {"--config="}, {"-config"},
		{"-s", "-x"}, {"-limit", "7"}, {"--limit=0x1F"}, {"-limit", "0o17"}, {"-limit", "0b101"}, {"-limit", "017"},
		{"-limit", "1_000"}, {"-limit", "_1"}, {"-limit", "1__0"}, {"-limit", "-3"}, {"-limit", "+3"}, {"-limit", "abc"},
		{"-limit", "9223372036854775807"}, {"-limit", "9223372036854775808"}, {"-limit", "-9223372036854775808"}, {"-limit", ""},
		{"-after", "-1"}, {"-timeout", "1m30s"}, {"-timeout", "1.5h"}, {"-timeout", "bad"}, {"-timeout", "0"}, {"-timeout", "300ms"},
		{"-goal", ""}, {"-goal=x"}, {"-label", "a", "-label", "b"}, {"-attr", "k=v", "--attr=x=y=z"}, {"-attr", "=v"}, {"-attr", "novalue"},
		{"-nope"}, {"--nope=1"}, {"-h"}, {"--help"}, {"-help=1"}, {"---x"}, {"-=x"}, {"--=x"}, {"-"}, {"--", "-x"}, {"a", "-x"},
		{"a", "-x", "b", "--limit", "3", "c"}, {"--", "a", "-x"}, {"a", "--", "-x", "b"}, {"-x", "-", "-limit", "2"},
		{"-limit"}, {"a", "-limit"}, {"-s", "v", "a", "-nope"},
	},
	"pf cancel": {{}, {"wi_x"}, {"--no-such-flag", "x"}, {"wi_x", "--no-such-flag"}, {"-h"}, {"--", "x"}, {"-", "x"}},
	"pf":        {{"--json", "version"}, {"-version"}, {"--bogus"}, {"-json=nope", "x"}, {"cancel", "--json"}, {"--config", "a", "--json", "x"}},
}

var quotes = []string{"", "a", "a \"b\"\tc", `back\slash`, "\x00\x07\x7f", "é☃", " ", "\U0001F600", "\ufeff", "\u00ad", "line\nbreak"}

var durations = []string{"0", "0s", "1ns", "1us", "1µs", "1.5ms", "1s", "60s", "90m", "1h0m0s", "1.5h", "-2m", "+3s", "100h", ".5s", "5.s", "1e3s", "bad", "", "3", "2h45m30.5s", "9223372036854775807ns", "9223372036854775808ns"}

func build() File {
	f := File{Note: "written by " + regen, Sets: sets, Defaults: map[string]string{}}
	byName := map[string]Set{}
	for _, s := range sets {
		byName[s.Name] = s
		var buf bytes.Buffer
		fs := flag.NewFlagSet(s.Name, flag.ContinueOnError)
		fs.SetOutput(&buf)
		define(fs, s)
		fs.PrintDefaults()
		f.Defaults[s.Name] = buf.String()
	}
	for _, name := range []string{"pf verb", "pf cancel", "pf"} {
		for _, mode := range []string{"parse", "command"} {
			for _, argv := range argvs[name] {
				var buf bytes.Buffer
				fs := flag.NewFlagSet(name, flag.ContinueOnError)
				fs.SetOutput(&buf)
				define(fs, byName[name])
				c := Case{Set: name, Mode: mode, Argv: append([]string{}, argv...), Values: map[string]string{}}
				var err error
				var rest []string
				if mode == "parse" {
					err = fs.Parse(argv)
					rest = fs.Args()
				} else {
					rest, err = parseCommandArgs(fs, argv)
				}
				if err != nil {
					s := err.Error()
					c.Err = &s
					c.Help = errors.Is(err, flag.ErrHelp)
				}
				if rest == nil {
					rest = []string{}
				}
				c.Rest = rest
				c.Output = buf.String()
				fs.VisitAll(func(fl *flag.Flag) { c.Values[fl.Name] = fl.Value.String() })
				c.Set_ = []string{}
				fs.Visit(func(fl *flag.Flag) { c.Set_ = append(c.Set_, fl.Name) })
				f.Cases = append(f.Cases, c)
			}
		}
	}
	for _, q := range quotes {
		f.Quote = append(f.Quote, [2]string{q, fmt.Sprintf("%q", q)})
	}
	for _, d := range durations {
		v, err := time.ParseDuration(d)
		out := "error"
		if err == nil {
			out = v.String()
		}
		f.Durations = append(f.Durations, [2]string{d, out})
	}
	return f
}

func TestC0FlagVectors(t *testing.T) {
	b, err := json.MarshalIndent(build(), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, '\n')
	if os.Getenv("PF_WRITE_C0_VECTORS") == "1" {
		if err := os.WriteFile(vecPath, b, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	have, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("read %s: %v (regenerate: %s)", vecPath, err, regen)
	}
	if !bytes.Equal(have, b) {
		t.Fatalf("%s is stale; regenerate: %s", vecPath, regen)
	}
}
