// The yaml package: gopkg.in/yaml.v3 v3.0.1's node trees and decoding in TS
// (polyforge#286 dev.29 B1). Since dev.30 COMPAT the text is parsed by npm
// `yaml` (compose.ts builds yaml.v3's Node trees: its tags, lines and
// refusals; the syntax errors are npm `yaml`'s); resolve.go and the decoder
// of decode.go stay ports, so a scalar resolves and a typed decode fails as
// the Go pf's did.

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
