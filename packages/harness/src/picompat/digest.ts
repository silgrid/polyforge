// digest.ts — Go: internal/polyforge/runtime/picompat.go piEmbeddedResourceDigest (polyforge#286 dev.29 HX2).
//
// The digest of an extension set's file tree, the self-check cache key's resource dimension: every file under the
// root by its slash-separated relative path, sorted bytewise, each folded in as `<path>\0<length>\0<bytes>`; SHA-256,
// lowercase hex. The tree itself is the authority — a hand-written file list would silently stop covering a new or
// renamed file. Equal to Go's value for the same tree.

/** The SHA-256 hex digest of root's file tree; rejects when the tree cannot be read. */
export function extensionTreeDigest(root: string): Promise<string> {
  void root;
  throw new Error('unimplemented: extensionTreeDigest');
}
