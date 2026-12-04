// Command hx2xval is the Go side of the harness frame and self-check cross-implementation tests (polyforge#286
// dev.29 HX2): packages/harness's test/frame/xval.test.ts and test/picompat/xval.test.ts build it with GOWORK=off
// and compare its answers with the TS port's.
//
//	hx2xval lines <max>          stdin: a byte stream; stdout: one JSON line per readBoundedLine result
//	                             ({"line":…} or {"tooLong":true}) — the runtime's own unexported reader, linked
//	hx2xval signals              Go's syscall.Signal(n).String() for n = 1..64, one JSON array
//	hx2xval digest <dir>         piEmbeddedResourceDigest's algorithm over the directory tree (os.DirFS)
//	hx2xval embedded             the same over the step agent resources the Go pf embeds (stepagentassets.FS),
//	                             then the embedded file list, one JSON object
//	hx2xval wire                 stdin: JSON {"id","text"}; stdout: Go's claudeUserMessage and the piCommand lines
//	                             (prompt, and the steer form) — the runtime's own unexported framer, linked
//
// It is deleted with the Go engine it exercises.
package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"sort"
	"strconv"
	"syscall"
	_ "unsafe" // go:linkname

	_ "github.com/silgrid/polyforge/internal/polyforge/runtime" // the linked functions' package
	"github.com/silgrid/polyforge/internal/polyforge/runtime/stepagentassets"
)

//go:linkname readBoundedLine github.com/silgrid/polyforge/internal/polyforge/runtime.readBoundedLine
func readBoundedLine(br *bufio.Reader, max int) (line string, tooLong bool, err error)

//go:linkname claudeUserMessage github.com/silgrid/polyforge/internal/polyforge/runtime.claudeUserMessage
func claudeUserMessage(id, text string) ([]byte, error)

// piCommand mirrors runtime.piCommand field for field (its JSON is what writeCommand writes).
type piCommand struct {
	ID                string `json:"id,omitempty"`
	Type              string `json:"type"`
	Message           string `json:"message"`
	StreamingBehavior string `json:"streamingBehavior,omitempty"`
}

// treeDigest is runtime.piEmbeddedResourceDigest over any fs.FS (the function itself reads only the embed).
func treeDigest(fsys fs.FS) (string, []string, error) {
	var files []string
	if err := fs.WalkDir(fsys, ".", func(p string, de fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !de.IsDir() {
			files = append(files, p)
		}
		return nil
	}); err != nil {
		return "", nil, err
	}
	sort.Strings(files)
	digest := sha256.New()
	for _, p := range files {
		raw, err := fs.ReadFile(fsys, p)
		if err != nil {
			return "", nil, err
		}
		fmt.Fprintf(digest, "%s\x00%d\x00", p, len(raw))
		digest.Write(raw)
	}
	return hex.EncodeToString(digest.Sum(nil)), files, nil
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "hx2xval:", err)
	os.Exit(1)
}

func main() {
	if len(os.Args) < 2 {
		fail(fmt.Errorf("usage: hx2xval lines|signals|digest|embedded|wire"))
	}
	out := json.NewEncoder(os.Stdout)
	switch os.Args[1] {
	case "lines":
		max, err := strconv.Atoi(os.Args[2])
		if err != nil {
			fail(err)
		}
		br := bufio.NewReaderSize(os.Stdin, 64*1024)
		for {
			line, tooLong, err := readBoundedLine(br, max)
			if err != nil {
				return
			}
			if tooLong {
				_ = out.Encode(map[string]bool{"tooLong": true})
				continue
			}
			_ = out.Encode(map[string]string{"line": line})
		}
	case "signals":
		var names []string
		for i := 1; i <= 64; i++ {
			names = append(names, syscall.Signal(i).String())
		}
		_ = out.Encode(names)
	case "digest":
		d, _, err := treeDigest(os.DirFS(os.Args[2]))
		if err != nil {
			fail(err)
		}
		fmt.Println(d)
	case "embedded":
		d, files, err := treeDigest(stepagentassets.FS)
		if err != nil {
			fail(err)
		}
		_ = out.Encode(map[string]any{"digest": d, "files": files})
	case "wire":
		var in struct{ ID, Text string }
		if err := json.NewDecoder(os.Stdin).Decode(&in); err != nil {
			fail(err)
		}
		user, err := claudeUserMessage(in.ID, in.Text)
		if err != nil {
			fail(err)
		}
		prompt, _ := json.Marshal(piCommand{ID: in.ID, Type: "prompt", Message: in.Text})
		steer, _ := json.Marshal(piCommand{ID: in.ID, Type: "prompt", Message: in.Text, StreamingBehavior: "steer"})
		_ = out.Encode(map[string]string{"user": string(user), "prompt": string(prompt), "steer": string(steer)})
	default:
		fail(fmt.Errorf("unknown command %q", os.Args[1]))
	}
}
