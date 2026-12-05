package main

import (
	"reflect"
	"testing"
)

// The prompt trace: the digest is the text's sha256 and the headings are
// the level-1 ones outside fences, in order.
func TestPromptTraceFacts(t *testing.T) {
	p := "# Dispatch\nbody\n```\n# not a heading\n```\n## sub\n# Prohibited actions\n"
	if got := promptHeadings(p); !reflect.DeepEqual(got, []string{"# Dispatch", "# Prohibited actions"}) {
		t.Fatalf("headings %q", got)
	}
	if got := promptHeadings("no headings"); got == nil || len(got) != 0 {
		t.Fatalf("an unheaded prompt answers an empty list, got %#v", got)
	}
	if got := promptDigest("abc"); got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatalf("digest %s", got)
	}
}
