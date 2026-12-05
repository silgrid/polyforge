package b2gocompat

import (
	"math"
	"strconv"
	"testing"
	"time"
)

// The time sections (packages/pf-core/src/config/go/duration.ts):
// parse_duration = time.ParseDuration (ns as a decimal string),
// format_duration = time.Duration.String.

func init() {
	register("parse_duration", func(*testing.T) any { return parseDurationVectors() })
	register("format_duration", func(*testing.T) any { return formatDurationVectors() })
}

type parseDurVec struct {
	In gostr  `json:"in"`
	OK bool   `json:"ok"`
	NS string `json:"ns"`
}

type formatDurVec struct {
	NS  string `json:"ns"`
	Out gostr  `json:"out"`
}

var durationInputs = []string{
	"", "0", "+0", "-0", "00", "0.0", "+", "-", "0s", "-0s", "1h", "1.5h", "-1.5h", "+1.5h", "2h45m", "1h2m3s4ms5us6ns",
	"1µs", "1μs", "1us", "1ns", "1ms", "1s", "1m", "1h1", "1s1", "1", "-1", "1x", ".5s", "5.s", ".s", "-.s", "+.s", "..5s",
	"1..5s", "1.5.5s", "1.000000000000000000001s", "1.9999999999999999999999h", "0.000000001s", "0.0000000001s",
	"0.0000000005s", "0.0000000009s", "9223372036854775807ns", "9223372036854775808ns", "-9223372036854775808ns",
	"-9223372036854775809ns", "+9223372036854775808ns", "2562047h47m16.854775807s", "2562047h47m16.854775808s",
	"-2562047h47m16.854775808s", "-2562047h47m16.854775809s", "2562047h", "2562048h", "-2562048h", "2562047.7880152155h",
	"153722867m", "153722868m", "9223372036s", "9223372037s", "9223372036.854775807s", "9223372036.854775808s",
	"9223372036854775ms", "9223372036854776ms", "9223372036854775us", "9223372036854776us", "100000000000000000000ns",
	"10000000000000000000ns", "1000000000000000000ns", "0.1h", "0.01h", "1.1111111111111111111h", "3.5m", "0.5ns",
	"1.5ns", "0.99999999999999999999999h", "1e3s", "1 s", " 1s", "1s ", "1S", "1H", "1Ms", "1sm", "1ms1", "1hh", "1h-1m",
	"1h+1m", "-1h-1m", "1h 1m", "1mss", "1µ", "1μ", "1u", "1n", "1msec", "1sec", "1min", "1hour", "1d", "1w", "1y",
	"1µs1μs1us", "0h0m0s", "00000000000000000000001s", "1.00000000000000000000000000000000000000000000000001ns",
	"5m.5s", "1.h", "1.m", ".1.1s", "1h.", "1\xffs", "1s\xff", "1\xb5s", "1\xc2s", "\xc2\xb5s", "1٫5s", "１s",
	"9223372036854775807", "4611686018427387904ns4611686018427387904ns", "4611686018427387904ns4611686018427387903ns",
	"4611686018427387904ns4611686018427387905ns", "-4611686018427387904ns4611686018427387904ns",
	"2562047h47m16s854775807ns", "2562047h47m16s854775808ns", "0.333333333333333333333h", "1.0000000001ns",
	"18446744073709551615ns", "1.8446744073709551616e19ns",
}

func parseDurationVectors() []parseDurVec {
	in := append([]string{}, durationInputs...)
	r := newRand(4)
	alpha := []rune("0123456789.hmsnuµμ+- ")
	for range 400 {
		in = append(in, randRunes(r, alpha, 1+r.IntN(8)))
	}
	units := []string{"h", "m", "s", "ms", "us", "µs", "μs", "ns"}
	for range 300 {
		s := ""
		if r.IntN(4) == 0 {
			s = randString(r, "+-", 1)
		}
		for range 1 + r.IntN(4) {
			s += strconv.FormatUint(r.Uint64()>>uint(r.IntN(64)), 10)
			if r.IntN(2) == 0 {
				s += "." + randString(r, "0123456789", r.IntN(22))
			}
			s += units[r.IntN(len(units))]
		}
		in = append(in, s)
	}
	for range 200 {
		in = append(in, time.Duration(int64(r.Uint64())>>uint(r.IntN(64))).String())
	}
	var out []parseDurVec
	for _, s := range dedup(in) {
		d, err := time.ParseDuration(s)
		v := parseDurVec{In: gostr(s), OK: err == nil}
		if err == nil {
			v.NS = strconv.FormatInt(int64(d), 10)
		}
		out = append(out, v)
	}
	return out
}

func formatDurationVectors() []formatDurVec {
	ns := []int64{
		0, 1, -1, 9, 10, 999, 1000, -1000, 1001, 1100, 999999, 1000000, 1000001, 1500000, 999999999, 1000000000,
		-1000000000, 1000000001, 1500000000, 59999999999, 60000000000, 61000000000, 3599999999999, 3600000000000,
		3600000000001, 3661000000000, 86400000000000, math.MaxInt64, math.MinInt64, math.MinInt64 + 1, math.MaxInt64 - 1,
		int64(time.Hour) * 100000, int64(time.Microsecond) * 999, int64(time.Millisecond) * 999,
	}
	r := newRand(5)
	for range 400 {
		ns = append(ns, int64(r.Uint64())>>uint(r.IntN(64)))
	}
	for range 100 {
		ns = append(ns, r.Int64N(int64(time.Second))*int64(1-2*r.IntN(2)))
	}
	var out []formatDurVec
	seen := map[int64]bool{}
	for _, n := range ns {
		if seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, formatDurVec{NS: strconv.FormatInt(n, 10), Out: gostr(time.Duration(n).String())})
	}
	return out
}
