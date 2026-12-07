// Command fragments works the files a repository declares fragmented in
// .polyforge/fragments.conf (internal/docfrag: a head file plus one fragment
// per work item, assembled by a release). It works on the checkout it runs
// in, or the one -C names, and never commits.
//
//	go run ./tools/fragments [-C dir] compose <file>   print the file as a release assembles it
//	go run ./tools/fragments [-C dir] check            fragment shapes; no direct append beside waiting fragments
//	go run ./tools/fragments [-C dir] assemble         write each file's assembly, delete its fragments (release prep)
//	go run ./tools/fragments [-C dir] adopt [-tag T]   move sections appended past the latest tag (or T) into fragments
//
// Exit 0 on success, 1 on a refusal, 2 on a usage error.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/silgrid/polyforge/internal/docfrag"
)

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("fragments", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("C", ".", "the checkout to work on")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	rest := fs.Args()
	if len(rest) == 0 {
		fmt.Fprintln(stderr, "usage: fragments [-C dir] compose <file> | check | assemble | adopt [-tag T]")
		return 2
	}
	root, err := toplevel(*dir)
	if err != nil {
		fmt.Fprintln(stderr, "fragments:", err)
		return 1
	}
	c, err := docfrag.LoadConf(root)
	if err != nil {
		fmt.Fprintln(stderr, "fragments:", err)
		return 1
	}
	if len(c.Docs) == 0 && rest[0] != "compose" {
		fmt.Fprintf(stdout, "fragments: %s declares no fragmented file; nothing to do\n", docfrag.ConfPath)
		return 0
	}
	fail := func(err error) int { fmt.Fprintln(stderr, "fragments:", err); return 1 }
	switch rest[0] {
	case "compose":
		if len(rest) != 2 {
			fmt.Fprintln(stderr, "usage: fragments compose <file>")
			return 2
		}
		b, err := docfrag.Compose(root, filepath.ToSlash(rest[1]))
		if err != nil {
			return fail(err)
		}
		_, _ = stdout.Write(b)
	case "check":
		bad := 0
		for _, d := range c.Docs {
			frags, err := docfrag.Fragments(root, c, d)
			if err == nil {
				var head, released []byte
				var tag string
				if head, err = os.ReadFile(filepath.Join(root, filepath.FromSlash(d.Path))); err == nil {
					if tag, released, err = docfrag.LatestRelease(root, d.Path); err == nil {
						if err = docfrag.ReleasedHead(head, released, frags); err != nil {
							err = fmt.Errorf("%s (latest tag %s): %v", d.Path, tag, err)
						}
					}
				}
			}
			if err != nil {
				fmt.Fprintln(stderr, "fragments:", err)
				bad++
				continue
			}
			fmt.Fprintf(stdout, "%s: %d fragment(s) waiting in %s\n", d.Path, len(frags), d.Dir)
		}
		if bad > 0 {
			return 1
		}
	case "assemble":
		done, err := docfrag.Assemble(root, c)
		if err != nil {
			return fail(err)
		}
		if len(done) == 0 {
			fmt.Fprintln(stdout, "no fragment waits; nothing assembled")
		}
		for _, p := range done {
			fmt.Fprintf(stdout, "assembled %s; its fragments are deleted — commit both\n", p)
		}
	case "adopt":
		afs := flag.NewFlagSet("adopt", flag.ContinueOnError)
		afs.SetOutput(stderr)
		tag := afs.String("tag", "", "the release whose bytes stay in the file (default: the highest vX.Y.Z tag in HEAD's history)")
		if err := afs.Parse(rest[1:]); err != nil || afs.NArg() != 0 {
			return 2
		}
		for _, d := range c.Docs {
			t, released := *tag, []byte(nil)
			var err error
			if t == "" {
				t, released, err = docfrag.LatestRelease(root, d.Path)
			} else {
				released, err = gitShow(root, t+":"+d.Path)
			}
			if err != nil {
				return fail(err)
			}
			moved, err := docfrag.Adopt(root, c, d, released)
			if err != nil {
				return fail(err)
			}
			if len(moved) == 0 {
				fmt.Fprintf(stdout, "%s: nothing past %s; nothing moved\n", d.Path, t)
				continue
			}
			fmt.Fprintf(stdout, "%s: cut back to %s; its sections moved into %s — commit them\n", d.Path, t, strings.Join(moved, ", "))
		}
	default:
		fmt.Fprintf(stderr, "fragments: unknown command %q\n", rest[0])
		return 2
	}
	return 0
}

func toplevel(dir string) (string, error) {
	b, err := gitOut(dir, "rev-parse", "--show-toplevel")
	return strings.TrimSpace(string(b)), err
}

func gitShow(root, obj string) ([]byte, error) { return gitOut(root, "show", obj) }

func gitOut(dir string, args ...string) ([]byte, error) {
	var out, errb bytes.Buffer
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return out.Bytes(), nil
}
