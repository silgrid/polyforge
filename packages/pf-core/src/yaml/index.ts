// The yaml package: a faithful TS port of the parsing half of
// gopkg.in/yaml.v3 v3.0.1 (polyforge#286 dev.29 B1). Same node trees,
// line/column numbers, resolved tags and error strings as the Go pf, for any
// input: the bytes go through ports of readerc.go, scannerc.go, parserc.go
// and decode.go (one TS file per Go file). conformance/go/yamlvec pins the
// Go behaviour; test/yaml-vectors.test.ts replays it.

export {
  DocumentNode, SequenceNode, MappingNode, ScalarNode, AliasNode,
  TaggedStyle, DoubleQuotedStyle, SingleQuotedStyle, LiteralStyle, FoldedStyle, FlowStyle,
  zeroNode, isZeroNode, nodeShortTag, nodeLongTag,
  type Node,
} from './node.ts';
export { YAMLError, YAMLTypeError, YAMLPanic } from './errors.ts';
export {
  Decoder, unmarshal, unmarshalNode, decodeNode, decodeInt, decodeBool, decodeString, decodeFloat,
  type DecodeOptions,
} from './yaml.ts';
export { shortTag, longTag, resolve } from './resolve.ts';
export { y, type YType, type YField, type YKind } from './types.ts';
/** The Go zero value of a descriptor's type (what a fresh `var v T` holds). */
export { zeroOf as zeroValue } from './decode.ts';
export { GoUint, GoAnyMap, type GoValue } from './values.ts';
export { GoTime } from './gotime.ts';
export { goQuote } from './goquote.ts';
