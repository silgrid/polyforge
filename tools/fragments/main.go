// Command fragments works the files a repository declares fragmented in
// .polyforge/fragments.conf (internal/docfrag: a head file plus one fragment
// per work item, assembled by a release). It works on the checkout it runs
// in, or the one -C names, and never commits.
//
//	go run ./tools/fragments [-C dir] compose <file>   print the file as a release assembles it
//	go run ./tools/fragments [-C dir] check            fragment shapes; no direct append beside waiting fragments
//	go run ./tools/fragments [-C dir] assemble         write each file's assembly, delete its fragments (release prep)
//	go run ./tools/fragments [-C dir] adopt [-tag T]   move sections appended past the latest tag (or T) into fragments
//	go run ./tools/fragments [-C dir] composed [-with P]... <command>
//	                                                  run the bash command in a throwaway clone of HEAD whose fragments are assembled
//
// composed is the release's view before the release: the clone (its tags
// included) gets assemble's result committed, -with copies each named
// untracked path (a build output a test needs) from the checkout into it,
// and the command runs at its root. Uncommitted changes are not in it. The
// clone is removed afterwards; a killed run leaves only its directory
// under $TMPDIR (fragments-composed-*).
//
// Exit 0 on success, 1 on a refusal or a failed composed command, 2 on a
// usage error.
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
		fmt.Fprintln(stderr, "usage: fragments [-C dir] compose <file> | check | assemble | adopt [-tag T] | composed [-with P]... <command>")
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
	if len(c.Docs) == 0 && rest[0] != "compose" && rest[0] != "composed" {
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
	case "composed":
		cfs := flag.NewFlagSet("composed", flag.ContinueOnError)
		cfs.SetOutput(stderr)
		var with multi
		cfs.Var(&with, "with", "an untracked path of the checkout to copy into the composed tree (repeatable)")
		if err := cfs.Parse(rest[1:]); err != nil || cfs.NArg() == 0 {
			fmt.Fprintln(stderr, "usage: fragments composed [-with P]... <command>")
			return 2
		}
		if err := composed(root, with, strings.Join(cfs.Args(), " "), stdout, stderr); err != nil {
			return fail(err)
		}
	default:
		fmt.Fprintf(stderr, "fragments: unknown command %q\n", rest[0])
		return 2
	}
	return 0
}

type multi []string

func (m *multi) String() string     { return strings.Join(*m, ",") }
func (m *multi) Set(v string) error { *m = append(*m, v); return nil }

func composed(root string, with []string, command string, stdout, stderr io.Writer) error {
	head, err := gitOut(root, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	if dirty, err := gitOut(root, "status", "--porcelain", "--untracked-files=no"); err == nil && len(bytes.TrimSpace(dirty)) > 0 {
		fmt.Fprintln(stderr, "fragments: composed: the checkout has uncommitted changes; the composed tree is HEAD without them")
	}
	tmp, err := os.MkdirTemp("", "fragments-composed-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	tree := filepath.Join(tmp, "tree")
	// --shared borrows the checkout's objects instead of copying them; the
	// clone lives only as long as this run.
	if _, err := gitOut(root, "clone", "-q", "--shared", "--no-checkout", root, tree); err != nil {
		return err
	}
	if _, err := gitOut(tree, "checkout", "-q", "--detach", strings.TrimSpace(string(head))); err != nil {
		return err
	}
	c, err := docfrag.LoadConf(tree)
	if err != nil {
		return err
	}
	done, err := docfrag.Assemble(tree, c)
	if err != nil {
		return err
	}
	if len(done) > 0 {
		// The release commits its assembly before it tags; tests that list
		// tracked files must see the fragments gone, as they will be. The
		// throwaway commit is never pushed, so no hook judges it.
		if _, err := gitOut(tree, "-c", "user.name=fragments", "-c", "user.email=fragments@example.invalid", "-c", "commit.gpgsign=false",
			"commit", "-q", "--no-verify", "-a", "-m", "assemble the fragments"); err != nil {
			return err
		}
	}
	for _, p := range with {
		src := filepath.Join(root, filepath.FromSlash(p))
		if _, err := os.Stat(src); err != nil {
			return fmt.Errorf("composed: -with %s: %v", p, err)
		}
		if err := copyTree(src, filepath.Join(tree, filepath.FromSlash(p))); err != nil {
			return fmt.Errorf("composed: -with %s: %v", p, err)
		}
	}
	fmt.Fprintf(stdout, "fragments: composed tree of %s (%d file(s) assembled): %s\n", strings.TrimSpace(string(head))[:12], len(done), command)
	cmd := exec.Command("bash", "-c", command)
	cmd.Dir, cmd.Stdout, cmd.Stderr = tree, stdout, stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("composed: the command failed in the composed tree: %v", err)
	}
	return nil
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		to := filepath.Join(dst, rel)
		info, err := d.Info()
		if err != nil {
			return err
		}
		switch {
		case d.IsDir():
			return os.MkdirAll(to, 0o755)
		case info.Mode()&os.ModeSymlink != 0:
			link, err := os.Readlink(p)
			if err != nil {
				return err
			}
			return os.Symlink(link, to)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
			return err
		}
		return os.WriteFile(to, b, info.Mode().Perm())
	})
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
