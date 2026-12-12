// The yaml.v3 leaf modules src/yaml keeps against Go (polyforge#286 dev.29 B1):
// resolve.go's resolve/parseTimestamp, Go strconv's ParseInt/ParseUint/
// ParseFloat/FormatFloat('g', -1), base64.StdEncoding.DecodeString and
// time.ParseDuration. Every expected value below is what Go 1.26.11 with
// gopkg.in/yaml.v3 v3.0.1 printed for the same input (a throwaway Go
// program; the differential run behind it compared ~157k generated inputs
// with zero mismatches).
//
// Encodings: a resolve result is `<tag>=<value>` with the value as
// i:<int> u:<uint64> f:<float64 bits, hex> s:<string> b:<bool> n (nil)
// t:<RFC3339Nano>|<UTC|Local|Fixed>|<GoString>, or `E:<error>`; a
// strconv result is `<value>|<syntax|range|>`; a base64 result is the
// decoded bytes re-encoded unpadded and the length, or ERR.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { YAMLError } from '../src/yaml/errors.ts';
import { GoTime, parseTimestamp } from '../src/yaml/gotime.ts';
import { stdDecodeString } from '../src/yaml/decode.ts';
import { parseDuration } from '../../pf-core/src/gostd/duration.ts';
import { longTag, resolve, resolvableTag, shortTag } from '../src/yaml/resolve.ts';
import { formatFloatG, parseFloat, parseInt, parseUint, underscoreOK } from '../../pf-core/src/gostd/strconv.ts';
import { GoUint } from '../src/yaml/values.ts';

const F64 = new DataView(new ArrayBuffer(8));
function bits(f: number): string {
  if (Number.isNaN(f)) return 'NaN';
  F64.setFloat64(0, f);
  return F64.getBigUint64(0).toString(16).padStart(16, '0');
}

function enc(v: unknown): string {
  if (v === null) return 'n';
  if (typeof v === 'bigint') return 'i:' + v;
  if (v instanceof GoUint) return 'u:' + v.value;
  if (typeof v === 'number') return 'f:' + bits(v);
  if (typeof v === 'string') return 's:' + v;
  if (typeof v === 'boolean') return 'b:' + v;
  if (v instanceof GoTime) return 't:' + v.rfc3339Nano() + '|' + v.loc + '|' + v.goString();
  throw new Error('unexpected value ' + String(v));
}

function resolved(tag: string, s: string): string {
  try {
    const [rtag, v] = resolve(tag, s);
    return rtag + '=' + enc(v);
  } catch (e) {
    if (e instanceof YAMLError) return 'E:' + e.message;
    throw e;
  }
}

const RESOLVE: [string, string, string][] = [
  ["", "", "!!null=n"],
  ["!!float", "", "E:yaml: cannot decode !!null `` as a !!float"],
  ["", "~", "!!null=n"],
  ["!!float", "~", "E:yaml: cannot decode !!null `~` as a !!float"],
  ["", "null", "!!null=n"],
  ["!!float", "null", "E:yaml: cannot decode !!null `null` as a !!float"],
  ["", "NULL", "!!null=n"],
  ["!!float", "NULL", "E:yaml: cannot decode !!null `NULL` as a !!float"],
  ["", "true", "!!bool=b:true"],
  ["!!float", "true", "E:yaml: cannot decode !!bool `true` as a !!float"],
  ["", "TRUE", "!!bool=b:true"],
  ["!!float", "TRUE", "E:yaml: cannot decode !!bool `TRUE` as a !!float"],
  ["", "tRUE", "!!str=s:tRUE"],
  ["!!float", "tRUE", "E:yaml: cannot decode !!str `tRUE` as a !!float"],
  ["", "false", "!!bool=b:false"],
  ["!!float", "false", "E:yaml: cannot decode !!bool `false` as a !!float"],
  ["", "yes", "!!str=s:yes"],
  ["!!float", "yes", "E:yaml: cannot decode !!str `yes` as a !!float"],
  ["", "on", "!!str=s:on"],
  ["!!float", "on", "E:yaml: cannot decode !!str `on` as a !!float"],
  ["", "y", "!!str=s:y"],
  ["!!float", "y", "E:yaml: cannot decode !!str `y` as a !!float"],
  ["", "<<", "!!str=s:<<"],
  ["!!float", "<<", "E:yaml: cannot decode !!str `<<` as a !!float"],
  ["", "0", "!!int=i:0"],
  ["!!float", "0", "!!float=f:0000000000000000"],
  ["", "-0", "!!int=i:0"],
  ["!!float", "-0", "!!float=f:0000000000000000"],
  ["", "+12", "!!int=i:12"],
  ["!!float", "+12", "!!float=f:4028000000000000"],
  ["", "012", "!!int=i:10"],
  ["!!float", "012", "!!float=f:4024000000000000"],
  ["", "08", "!!float=f:4020000000000000"],
  ["!!float", "08", "!!float=f:4020000000000000"],
  ["", "0x1F", "!!int=i:31"],
  ["!!float", "0x1F", "!!float=f:403f000000000000"],
  ["", "-0x10", "!!int=i:-16"],
  ["!!float", "-0x10", "!!float=f:c030000000000000"],
  ["", "0o17", "!!int=i:15"],
  ["!!float", "0o17", "!!float=f:402e000000000000"],
  ["", "-0o17", "!!int=i:-15"],
  ["!!float", "-0o17", "!!float=f:c02e000000000000"],
  ["", "0b101", "!!int=i:5"],
  ["!!float", "0b101", "!!float=f:4014000000000000"],
  ["", "-0b101", "!!int=i:-5"],
  ["!!float", "-0b101", "!!float=f:c014000000000000"],
  ["", "0b2", "!!str=s:0b2"],
  ["!!float", "0b2", "E:yaml: cannot decode !!str `0b2` as a !!float"],
  ["", "1_000", "!!int=i:1000"],
  ["!!float", "1_000", "!!float=f:408f400000000000"],
  ["", "_1", "!!str=s:_1"],
  ["!!float", "_1", "E:yaml: cannot decode !!str `_1` as a !!float"],
  ["", "1_", "!!int=i:1"],
  ["!!float", "1_", "!!float=f:3ff0000000000000"],
  ["", "9223372036854775807", "!!int=i:9223372036854775807"],
  ["!!float", "9223372036854775807", "!!float=f:43e0000000000000"],
  ["", "9223372036854775808", "!!int=u:9223372036854775808"],
  ["!!float", "9223372036854775808", "E:yaml: cannot decode !!int `9223372036854775808` as a !!float"],
  ["", "-9223372036854775808", "!!int=i:-9223372036854775808"],
  ["!!float", "-9223372036854775808", "!!float=f:c3e0000000000000"],
  ["", "-9223372036854775809", "!!float=f:c3e0000000000000"],
  ["!!float", "-9223372036854775809", "!!float=f:c3e0000000000000"],
  ["", "18446744073709551615", "!!int=u:18446744073709551615"],
  ["!!float", "18446744073709551615", "E:yaml: cannot decode !!int `18446744073709551615` as a !!float"],
  ["", "18446744073709551616", "!!float=f:43f0000000000000"],
  ["!!float", "18446744073709551616", "!!float=f:43f0000000000000"],
  ["", "0xffffffffffffffff", "!!int=u:18446744073709551615"],
  ["!!float", "0xffffffffffffffff", "E:yaml: cannot decode !!int `0xffffffffffffffff` as a !!float"],
  ["", "0b10000000000000000000000000000000000000000000000000000000000000000", "!!str=s:0b10000000000000000000000000000000000000000000000000000000000000000"],
  ["!!float", "0b10000000000000000000000000000000000000000000000000000000000000000", "E:yaml: cannot decode !!str `0b10000000000000000000000000000000000000000000000000000000000000000` as a !!float"],
  ["", "-0b1000000000000000000000000000000000000000000000000000000000000000", "!!int=i:-9223372036854775808"],
  ["!!float", "-0b1000000000000000000000000000000000000000000000000000000000000000", "!!float=f:c3e0000000000000"],
  ["", "0o1777777777777777777777", "!!int=u:18446744073709551615"],
  ["!!float", "0o1777777777777777777777", "E:yaml: cannot decode !!int `0o1777777777777777777777` as a !!float"],
  ["", "0o2000000000000000000000", "!!str=s:0o2000000000000000000000"],
  ["!!float", "0o2000000000000000000000", "E:yaml: cannot decode !!str `0o2000000000000000000000` as a !!float"],
  ["", ".inf", "!!float=f:7ff0000000000000"],
  ["!!float", ".inf", "!!float=f:7ff0000000000000"],
  ["", "-.Inf", "!!float=f:fff0000000000000"],
  ["!!float", "-.Inf", "!!float=f:fff0000000000000"],
  ["", "+.INF", "!!float=f:7ff0000000000000"],
  ["!!float", "+.INF", "!!float=f:7ff0000000000000"],
  ["", ".nan", "!!float=f:NaN"],
  ["!!float", ".nan", "!!float=f:NaN"],
  ["", ".Nan", "!!str=s:.Nan"],
  ["!!float", ".Nan", "E:yaml: cannot decode !!str `.Nan` as a !!float"],
  ["", "inf", "!!str=s:inf"],
  ["!!float", "inf", "E:yaml: cannot decode !!str `inf` as a !!float"],
  ["", "+inf", "!!str=s:+inf"],
  ["!!float", "+inf", "E:yaml: cannot decode !!str `+inf` as a !!float"],
  ["", "1e3", "!!float=f:408f400000000000"],
  ["!!float", "1e3", "!!float=f:408f400000000000"],
  ["", "1E3", "!!float=f:408f400000000000"],
  ["!!float", "1E3", "!!float=f:408f400000000000"],
  ["", "1e-3", "!!float=f:3f50624dd2f1a9fc"],
  ["!!float", "1e-3", "!!float=f:3f50624dd2f1a9fc"],
  ["", "1_000.5", "!!float=f:408f440000000000"],
  ["!!float", "1_000.5", "!!float=f:408f440000000000"],
  ["", "1.", "!!float=f:3ff0000000000000"],
  ["!!float", "1.", "!!float=f:3ff0000000000000"],
  ["", ".5", "!!float=f:3fe0000000000000"],
  ["!!float", ".5", "!!float=f:3fe0000000000000"],
  ["", "-.5", "!!float=f:bfe0000000000000"],
  ["!!float", "-.5", "!!float=f:bfe0000000000000"],
  ["", "._5", "!!str=s:._5"],
  ["!!float", "._5", "E:yaml: cannot decode !!str `._5` as a !!float"],
  ["", ".5_0", "!!float=f:3fe0000000000000"],
  ["!!float", ".5_0", "!!float=f:3fe0000000000000"],
  ["", "1e400", "!!str=s:1e400"],
  ["!!float", "1e400", "E:yaml: cannot decode !!str `1e400` as a !!float"],
  ["", "1e-400", "!!float=f:0000000000000000"],
  ["!!float", "1e-400", "!!float=f:0000000000000000"],
  ["", "0x1p-2", "!!str=s:0x1p-2"],
  ["!!float", "0x1p-2", "E:yaml: cannot decode !!str `0x1p-2` as a !!float"],
  ["", "1e3_0", "!!float=f:46293e5939a08cea"],
  ["!!float", "1e3_0", "!!float=f:46293e5939a08cea"],
  ["", "2001-12-14", "!!timestamp=t:2001-12-14T00:00:00Z|UTC|time.Date(2001, time.December, 14, 0, 0, 0, 0, time.UTC)"],
  ["!!float", "2001-12-14", "E:yaml: cannot decode !!str `2001-12-14` as a !!float"],
  ["", "2001-12-14t21:59:43.10-05:00", "!!timestamp=t:2001-12-14T21:59:43.1-05:00|Fixed|time.Date(2001, time.December, 14, 21, 59, 43, 100000000, time.Location(\"\"))"],
  ["!!float", "2001-12-14t21:59:43.10-05:00", "E:yaml: cannot decode !!str `2001-12-14t21:59:43.10-05:00` as a !!float"],
  ["", "2001-12-14T21:59:43.10Z", "!!timestamp=t:2001-12-14T21:59:43.1Z|UTC|time.Date(2001, time.December, 14, 21, 59, 43, 100000000, time.UTC)"],
  ["!!float", "2001-12-14T21:59:43.10Z", "E:yaml: cannot decode !!str `2001-12-14T21:59:43.10Z` as a !!float"],
  ["", "2001-12-14 21:59:43.10", "!!timestamp=t:2001-12-14T21:59:43.1Z|UTC|time.Date(2001, time.December, 14, 21, 59, 43, 100000000, time.UTC)"],
  ["!!float", "2001-12-14 21:59:43.10", "E:yaml: cannot decode !!str `2001-12-14 21:59:43.10` as a !!float"],
  ["", "2001-12-14T21:59:43", "!!str=s:2001-12-14T21:59:43"],
  ["!!float", "2001-12-14T21:59:43", "E:yaml: cannot decode !!str `2001-12-14T21:59:43` as a !!float"],
  ["", "2001-2-29", "!!str=s:2001-2-29"],
  ["!!float", "2001-2-29", "E:yaml: cannot decode !!str `2001-2-29` as a !!float"],
  ["", "2000-2-29", "!!timestamp=t:2000-02-29T00:00:00Z|UTC|time.Date(2000, time.February, 29, 0, 0, 0, 0, time.UTC)"],
  ["!!float", "2000-2-29", "E:yaml: cannot decode !!str `2000-2-29` as a !!float"],
  ["", "2001-12-14T23:59:59+00:00", "!!timestamp=t:2001-12-14T23:59:59Z|Local|time.Date(2001, time.December, 14, 23, 59, 59, 0, time.Local)"],
  ["!!float", "2001-12-14T23:59:59+00:00", "E:yaml: cannot decode !!str `2001-12-14T23:59:59+00:00` as a !!float"],
  ["", "2001-12-14T23:59:59+24:00", "!!timestamp=t:2001-12-14T23:59:59+24:00|Fixed|time.Date(2001, time.December, 14, 23, 59, 59, 0, time.Location(\"\"))"],
  ["!!float", "2001-12-14T23:59:59+24:00", "E:yaml: cannot decode !!str `2001-12-14T23:59:59+24:00` as a !!float"],
  ["", "2001-12-14T23:59:59+05:60", "!!timestamp=t:2001-12-14T23:59:59+06:00|Fixed|time.Date(2001, time.December, 14, 23, 59, 59, 0, time.Location(\"\"))"],
  ["!!float", "2001-12-14T23:59:59+05:60", "E:yaml: cannot decode !!str `2001-12-14T23:59:59+05:60` as a !!float"],
  ["", "é1", "!!str=s:é1"],
  ["!!float", "é1", "E:yaml: cannot decode !!str `é1` as a !!float"],
  ["", "abc", "!!str=s:abc"],
  ["!!float", "abc", "E:yaml: cannot decode !!str `abc` as a !!float"],
  ["", "1:20", "!!str=s:1:20"],
  ["!!float", "1:20", "E:yaml: cannot decode !!str `1:20` as a !!float"],
];

// [input, ParseInt(s,0,64), ParseUint(s,0,64), ParseInt(s,10,64), ParseFloat(s,64) bits]
const STRCONV: [string, string, string, string, string][] = [
  ["", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0", "0|", "0|", "0|", "0000000000000000|"],
  ["-0", "0|", "0|syntax", "0|", "8000000000000000|"],
  ["+5", "5|", "0|syntax", "5|", "4014000000000000|"],
  ["0x", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0x1F", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0X1f", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0o17", "15|", "15|", "0|syntax", "0000000000000000|syntax"],
  ["0b101", "5|", "5|", "0|syntax", "0000000000000000|syntax"],
  ["017", "15|", "15|", "17|", "4031000000000000|"],
  ["08", "0|syntax", "0|syntax", "8|", "4020000000000000|"],
  ["1_000", "1000|", "1000|", "0|syntax", "408f400000000000|"],
  ["0x_1F", "31|", "31|", "0|syntax", "0000000000000000|syntax"],
  ["0_7", "7|", "7|", "0|syntax", "401c000000000000|"],
  ["1__0", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["9223372036854775807", "9223372036854775807|", "9223372036854775807|", "9223372036854775807|", "43e0000000000000|"],
  ["9223372036854775808", "9223372036854775807|range", "9223372036854775808|", "9223372036854775807|range", "43e0000000000000|"],
  ["-9223372036854775809", "-9223372036854775808|range", "0|syntax", "-9223372036854775808|range", "c3e0000000000000|"],
  ["18446744073709551615", "9223372036854775807|range", "18446744073709551615|", "9223372036854775807|range", "43f0000000000000|"],
  ["18446744073709551616", "9223372036854775807|range", "18446744073709551615|range", "9223372036854775807|range", "43f0000000000000|"],
  ["99999999999999999999x", "9223372036854775807|range", "18446744073709551615|range", "9223372036854775807|range", "0000000000000000|syntax"],
  ["inf", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|"],
  ["+Infinity", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|"],
  ["-infin", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["nan", "0|syntax", "0|syntax", "0|syntax", "NaN|"],
  ["+nan", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["1e3", "0|syntax", "0|syntax", "0|syntax", "408f400000000000|"],
  [".5e-3", "0|syntax", "0|syntax", "0|syntax", "3f40624dd2f1a9fc|"],
  ["1_0.5", "0|syntax", "0|syntax", "0|syntax", "4025000000000000|"],
  ["1e_3", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["0x1p-2", "0|syntax", "0|syntax", "0|syntax", "3fd0000000000000|"],
  ["0x1.8p1", "0|syntax", "0|syntax", "0|syntax", "4008000000000000|"],
  ["0x1", "1|", "1|", "0|syntax", "0000000000000000|syntax"],
  ["0x1p-1075", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|"],
  ["0x1p1024", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["1e400", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["4.9e-324", "0|syntax", "0|syntax", "0|syntax", "0000000000000001|"],
  ["1.7976931348623159e308", "0|syntax", "0|syntax", "0|syntax", "7ff0000000000000|range"],
  ["1.2.3", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  [" 1", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
  ["é", "0|syntax", "0|syntax", "0|syntax", "0000000000000000|syntax"],
];

const FORMAT_G: [number, string][] = [
  [0, "0"],
  [-0, "-0"],
  [1, "1"],
  [-1, "-1"],
  [0.1, "0.1"],
  [1000000, "1e+06"],
  [999999, "999999"],
  [123456, "123456"],
  [1234567, "1.234567e+06"],
  [1e+21, "1e+21"],
  [100000000000000000000, "1e+20"],
  [0.0001, "0.0001"],
  [0.00001, "1e-05"],
  [1.5e-7, "1.5e-07"],
  [5e-324, "5e-324"],
  [1.7976931348623157e+308, "1.7976931348623157e+308"],
  [Infinity, "+Inf"],
  [-Infinity, "-Inf"],
  [NaN, "NaN"],
  [100, "100"],
  [1e+100, "1e+100"],
  [0.000123, "0.000123"],
  [12345.678, "12345.678"],
  [9007199254740992, "9.007199254740992e+15"],
  [-2.5e-300, "-2.5e-300"],
];

const BASE64: [string, string][] = [
  ["", "|0"],
  ["QQ==", "QQ|1"],
  ["QQ=", "ERR"],
  ["QQ", "ERR"],
  ["QUI=", "QUI|2"],
  ["QUJD", "QUJD|3"],
  ["QUJD\n", "QUJD|3"],
  ["Q\nU\nJ\nD", "QUJD|3"],
  ["QQ==\n", "QQ|1"],
  ["QQ==x", "ERR"],
  ["QQ=\n=", "QQ|1"],
  ["QR==", "QQ|1"],
  ["Q===", "ERR"],
  ["QQ==QQ==", "ERR"],
  ["aGVsbG8gd29ybGQ=", "aGVsbG8gd29ybGQ|11"],
  ["é===", "ERR"],
];

const DURATION: [string, string][] = [
  ["0", "0"],
  ["-0", "0"],
  ["", "ERR"],
  ["1h", "3600000000000"],
  ["1.5h", "5400000000000"],
  ["-1.5h", "-5400000000000"],
  ["+2m3s", "123000000000"],
  ["300ms", "300000000"],
  ["1µs", "1000"],
  ["1μs", "1000"],
  ["1us", "1000"],
  ["1ns", "1"],
  ["9223372036854775807ns", "9223372036854775807"],
  ["9223372036854775808ns", "ERR"],
  ["-9223372036854775808ns", "-9223372036854775808"],
  ["2562047h47m16.854775807s", "9223372036854775807"],
  ["2562047h47m16.854775808s", "ERR"],
  [".5s", "500000000"],
  ["5.s", "5000000000"],
  [".s", "ERR"],
  ["1", "ERR"],
  ["1d", "ERR"],
  ["1h1", "ERR"],
  ["3.000000000000000000001s", "3000000000"],
];

// A few more explicit tags (resolve with !!int, !!timestamp, !!str, a custom tag).
RESOLVE.push(
  ['!!int', '12', '!!int=i:12'],
  ['!!int', 'abc', 'E:yaml: cannot decode !!str `abc` as a !!int'],
  ['!!int', '18446744073709551615', '!!int=u:18446744073709551615'],
  ['!!timestamp', '12', 'E:yaml: cannot decode !!int `12` as a !!timestamp'],
  ['!!timestamp', '2001-12-14', '!!timestamp=t:2001-12-14T00:00:00Z|UTC|time.Date(2001, time.December, 14, 0, 0, 0, 0, time.UTC)'],
  ['!!str', '12', '!!str=s:12'],
  ['!!binary', 'abc', '!!binary=s:abc'],
  ['!foo', '12', '!foo=s:12'],
  ['tag:yaml.org,2002:int', '12', '!!int=i:12'],
);

test('resolve: implicit types, the explicit-tag check, !!float from an int', () => {
  for (const [tag, s, want] of RESOLVE) assert.equal(resolved(tag, s), want, `resolve(${JSON.stringify(tag)}, ${JSON.stringify(s)})`);
});

test('shortTag / longTag / resolvableTag', () => {
  assert.equal(shortTag('tag:yaml.org,2002:str'), '!!str');
  assert.equal(shortTag('tag:yaml.org,2002:foo'), '!!foo');
  assert.equal(shortTag('!foo'), '!foo');
  assert.equal(longTag('!!str'), 'tag:yaml.org,2002:str');
  assert.equal(longTag('!!foo'), 'tag:yaml.org,2002:foo');
  assert.equal(longTag('!foo'), '!foo');
  for (const t of ['', '!!str', '!!bool', '!!int', '!!float', '!!null', '!!timestamp']) assert.equal(resolvableTag(t), true, t);
  for (const t of ['!!binary', '!!map', '!!seq', '!!merge', '!foo']) assert.equal(resolvableTag(t), false, t);
});

test('strconv: ParseInt / ParseUint (base 0 and 10), ParseFloat', () => {
  for (const [s, i0, u0, i10, f] of STRCONV) {
    const a = parseInt(s, 0, 64);
    assert.equal(`${a.v}|${a.err ?? ''}`, i0, `ParseInt(${JSON.stringify(s)}, 0)`);
    const b = parseUint(s, 0, 64);
    assert.equal(`${b.v}|${b.err ?? ''}`, u0, `ParseUint(${JSON.stringify(s)}, 0)`);
    const c = parseInt(s, 10, 64);
    assert.equal(`${c.v}|${c.err ?? ''}`, i10, `ParseInt(${JSON.stringify(s)}, 10)`);
    const d = parseFloat(s);
    assert.equal(`${bits(d.v)}|${d.err ?? ''}`, f, `ParseFloat(${JSON.stringify(s)})`);
  }
  assert.equal(underscoreOK('1_000'), true);
  assert.equal(underscoreOK('0x_1F'), true);
  assert.equal(underscoreOK('_1'), false);
  assert.equal(underscoreOK('1__0'), false);
  assert.equal(underscoreOK('1_'), false);
});

test('strconv: FormatFloat(f, \'g\', -1, 64)', () => {
  for (const [f, want] of FORMAT_G) assert.equal(formatFloatG(f), want, String(f));
});

test('base64.StdEncoding.DecodeString', () => {
  for (const [s, want] of BASE64) {
    const d = stdDecodeString(s);
    const got = d === null ? 'ERR' : Buffer.from(d).toString('base64').replace(/=+$/, '') + '|' + d.length;
    assert.equal(got, want, JSON.stringify(s));
  }
});

test('time.ParseDuration', () => {
  for (const [s, want] of DURATION) {
    const d = parseDuration(s);
    assert.equal(d === null ? 'ERR' : d.toString(), want, JSON.stringify(s));
  }
});

test('parseTimestamp: zones, RFC 3339 text, GoString, map-key identity', () => {
  const z = parseTimestamp('2001-12-14t21:59:43.10-05:00')!;
  assert.equal(z.rfc3339Nano(), '2001-12-14T21:59:43.1-05:00');
  assert.equal(z.loc, 'Fixed');
  assert.equal(z.goString(), 'time.Date(2001, time.December, 14, 21, 59, 43, 100000000, time.Location(""))');
  assert.equal(z.unixSeconds(), 1008385183);
  const n = parseTimestamp('2001-12-14 21:59:43.123456789123')!;
  assert.equal(n.rfc3339Nano(), '2001-12-14T21:59:43.123456789Z');
  assert.equal(n.loc, 'UTC');
  assert.equal(parseTimestamp('2001-12-14T21:59:43+00:00')!.loc, 'Local');
  assert.equal(parseTimestamp('2001-12-14T21:59:43+24:00')!.rfc3339Nano(), '2001-12-14T21:59:43+24:00');
  assert.equal(parseTimestamp('2001-12-14T21:59:43+05:60')!.rfc3339Nano(), '2001-12-14T21:59:43+06:00');
  for (const bad of ['2001-12-14T21:59:43', '2001-2-29', '2001-12-14T24:00:00Z', '2001-12-14T23:59:60Z', '2001-12-14T21:59:43+25:00', '201-1-1', '2001-1-1x', '2001-13-1']) {
    assert.equal(parseTimestamp(bad), null, bad);
  }
  // Go's == on time.Time: the instant and the *Location pointer. UTC and
  // the cached whole-hour unnamed zones compare by instant; a 05:30 zone
  // is a fresh Location per Parse.
  assert.equal(parseTimestamp('2001-12-14')!.key(), parseTimestamp('2001-12-14 00:00:00')!.key());
  assert.equal(parseTimestamp('2001-12-14T05:00:00+05:00')!.key(), parseTimestamp('2001-12-14T05:00:00+05:00')!.key());
  assert.notEqual(parseTimestamp('2001-12-14T05:00:00+05:30')!.key(), parseTimestamp('2001-12-14T05:00:00+05:30')!.key());
  assert.notEqual(parseTimestamp('2001-12-14T00:00:00Z')!.key(), parseTimestamp('2001-12-14T00:00:00+00:00')!.key());
});
