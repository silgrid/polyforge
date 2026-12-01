package cli

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/aihubclient"
)

// Management face M1–M5 (same port, same auth, admin unless noted).
// Semantics ported from the v0 CLI: users, api-keys, projects
// (incl. membership), backup.

// ---------------------------------------------------------------------------
// whoami (polyforge#286)
// ---------------------------------------------------------------------------

var cmdWhoami = &Command{
	Name:    "whoami",
	Group:   GroupMgmt,
	Summary: "The calling key's user: id, display name, type, global role, key scope",
	Usage: "pf whoami\n" +
		"\n" +
		"Reads GET /api/v1/me through the Cell's connection (any key). --json is\n" +
		"the server body: {id, display_name, user_type, role, project_scope?}.",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) != 0 {
			return fmt.Errorf("whoami: no arguments")
		}
		raw, err := ctx.aihub().Me()
		if err != nil {
			return err
		}
		finishAs(ctx, raw, func(me *api.Me) {
			scope := "unscoped key"
			if me.ProjectScope != "" {
				scope = "key scoped to project " + me.ProjectScope
			}
			fmt.Fprintf(ctx.Stdout, "%s (%s): %s user, global role %s, %s\n", me.DisplayName, me.ID, me.UserType, me.Role, scope)
		})
		return nil
	},
}

// ---------------------------------------------------------------------------
// users (M1)
// ---------------------------------------------------------------------------

var cmdUsers = &Command{
	Name:    "users",
	Group:   GroupMgmt,
	Summary: "User management (M1, admin only; search also for active-project maintainers)",
	Usage: "pf users create --display-name N [--email E] [--user-type human|machine] [--role writer|admin]\n" +
		"pf users list\n" +
		"pf users get <id>\n" +
		"pf users patch <id> [--display-name N] [--role writer|admin]\n" +
		"pf users search <text>\n" +
		"\n" +
		"create: a human user (the default type) needs --email; a machine user\n" +
		"needs none. Give the new user an api key with `pf api-keys create --user <id>`.\n" +
		"search (an admin, or a human maintainer of an active project) lists the\n" +
		"human users whose display name contains <text>: id, type and display\n" +
		"name only, at most 20 rows (total counts every match).",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("users: expected create|list|get|patch|search")
		}
		client := ctx.aihub()
		sub, rest := args[0], args[1:]
		switch sub {
		case "create":
			f := subFlags(ctx, "users create")
			name := f.String("display-name", "", "human-readable display name (required)")
			email := f.String("email", "", "email address (required for a human user)")
			kind := f.String("user-type", "human", "human|machine")
			role := f.String("role", "writer", "writer|admin (global role)")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(rest) != 0 || *name == "" {
				return fmt.Errorf("users create: --display-name is required")
			}
			raw, err := client.CreateUser(aihubclient.UserCreateRequest{
				DisplayName: *name,
				Email:       *email,
				UserType:    *kind,
				Role:        *role,
			})
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(u *api.User) {
				fmt.Fprintf(ctx.Stdout, "created user %s (%s, %s)\n", u.ID, u.UserType, u.Role)
			})
			return nil
		case "list":
			raw, err := client.ListUsers()
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(l *itemList[api.User]) {
				renderUsers(ctx.Stdout, l.Items)
			})
			return nil
		case "get":
			if len(rest) != 1 {
				return fmt.Errorf("users get: expected exactly one user id")
			}
			raw, err := client.GetUser(rest[0])
			if err != nil {
				return err
			}
			ctx.finish(raw, func() { printJSON(ctx.Stdout, raw) })
			return nil
		case "patch":
			f := subFlags(ctx, "users patch")
			name := f.String("display-name", "", "new display name")
			role := f.String("role", "", "writer|admin")
			ids, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(ids) != 1 || (*name == "" && *role == "") {
				return fmt.Errorf("users patch: expected <id> and at least one of --display-name / --role")
			}
			raw, err := client.PatchUser(ids[0], aihubclient.UserPatchRequest{
				DisplayName: *name,
				Role:        *role,
			})
			if err != nil {
				return err
			}
			ctx.finishLine(raw, "user %s updated\n", ids[0])
			return nil
		case "search":
			if len(rest) != 1 || strings.TrimSpace(rest[0]) == "" {
				return fmt.Errorf("users search: expected exactly one non-blank search text (quote a name with spaces)")
			}
			raw, err := client.SearchUsers(rest[0])
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(l *api.ListResponse[api.UserSummary]) {
				renderUserSearch(ctx.Stdout, l)
			})
			return nil
		default:
			return fmt.Errorf("users: unknown action %q", sub)
		}
	},
}

// ---------------------------------------------------------------------------
// api-keys (M2)
// ---------------------------------------------------------------------------

var cmdApiKeys = &Command{
	Name:    "api-keys",
	Group:   GroupMgmt,
	Summary: "API key management (M2, admin only; plaintext shown exactly once)",
	Usage: "pf api-keys create --user U [--name N] [--project-scope P]\n" +
		"pf api-keys list\n" +
		"pf api-keys revoke <id>",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("api-keys: expected create|list|revoke")
		}
		client := ctx.aihub()
		sub, rest := args[0], args[1:]
		switch sub {
		case "create":
			f := subFlags(ctx, "api-keys create")
			user := f.String("user", "", "user id to mint the key for (required)")
			scope := f.String("project-scope", "", "optional project scope (narrows, never grants)")
			name := f.String("name", "", "optional key name")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(rest) != 0 || *user == "" {
				return fmt.Errorf("api-keys create: --user is required")
			}
			req := aihubclient.ApiKeyCreateRequest{UserID: *user, Name: *name}
			if *scope != "" {
				req.ProjectID = strPtr(*scope)
			}
			raw, err := client.CreateApiKey(req)
			if err != nil {
				return err
			}
			ctx.finish(raw, func() {
				printJSON(ctx.Stdout, raw)
				fmt.Fprintln(ctx.Stdout, "NOTE: the key plaintext is shown exactly once and never stored.")
			})
			return nil
		case "list":
			raw, err := client.ListApiKeys()
			if err != nil {
				return err
			}
			ctx.finish(raw, func() {
				renderApiKeys(ctx.Stdout, raw)
			})
			return nil
		case "revoke":
			if len(rest) != 1 {
				return fmt.Errorf("api-keys revoke: expected exactly one key id")
			}
			raw, err := client.RevokeApiKey(rest[0])
			if err != nil {
				return err
			}
			ctx.finishLine(raw, "key %s revoked\n", rest[0])
			return nil
		default:
			return fmt.Errorf("api-keys: unknown action %q", sub)
		}
	},
}

// ---------------------------------------------------------------------------
// projects (M3), including membership add/remove
// ---------------------------------------------------------------------------

var cmdProjects = &Command{
	Name:    "projects",
	Group:   GroupMgmt,
	Summary: "Project and membership management (M3), plus the hard delete",
	Usage: "pf projects create --name N [--description D]\n" +
		"pf projects list [--show-deactivated]\n" +
		"pf projects get <id-or-name>\n" +
		"pf projects patch <id-or-name> [--repos name=url[,name=url...]]\n" +
		"pf projects members list <id-or-name>\n" +
		"pf projects members add <id-or-name> --user U --role viewer|writer|maintainer\n" +
		"pf projects members set-role <id-or-name> --user U --role viewer|writer|maintainer\n" +
		"pf projects members remove <id-or-name> --user U [--user U ...]\n" +
		"pf projects delete <id-or-name> [--yes]\n" +
		"\n" +
		"create is open to an admin and to any human user's unscoped key; the\n" +
		"creator becomes the project's maintainer. members list answers any\n" +
		"member (display names included); add, set-role and remove need a\n" +
		"maintainer of the project or an admin, and the last maintainer can be\n" +
		"neither removed nor demoted (CORE-409 LAST_MAINTAINER).\n" +
		"\n" +
		"list is open to every key: an admin sees every project, anyone else the\n" +
		"projects they are a member of (any role); --show-deactivated adds the\n" +
		"deactivated ones, marked. get answers a member or an admin.\n" +
		"\n" +
		"delete is IRREVERSIBLE and takes no automatic backup: run `pf backup` first\n" +
		"(it does not include the git repos — copy the server's git/ directory too).\n" +
		"Every work item must be terminal and no unrevoked api key may be scoped\n" +
		"to the project. --yes skips the typed-name confirmation; a terminal\n" +
		"prompts for the project name, anything else cancels.\n",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("projects: expected create|list|get|patch|members|delete")
		}
		client := ctx.aihub()
		sub, rest := args[0], args[1:]
		switch sub {
		case "create":
			f := subFlags(ctx, "projects create")
			name := f.String("name", "", "project name (required)")
			desc := f.String("description", "", "optional project description")
			rest, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(rest) != 0 || *name == "" {
				return fmt.Errorf("projects create: --name is required")
			}
			raw, err := client.CreateProject(aihubclient.ProjectCreateRequest{Name: *name, Description: *desc})
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(p *api.Project) {
				fmt.Fprintf(ctx.Stdout, "created project %s (%s)\n", p.Name, p.ID)
			})
			return nil
		case "list":
			f := subFlags(ctx, "projects list")
			showDeactivated := f.Bool("show-deactivated", false, "also list deactivated projects (marked)")
			rest, lerr := parseCommandArgs(f, rest)
			if lerr != nil {
				return lerr
			}
			if len(rest) != 0 {
				return fmt.Errorf("projects list: unexpected arguments %v", rest)
			}
			raw, err := client.ListProjects(*showDeactivated)
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(l *itemList[api.Project]) {
				renderProjects(ctx.Stdout, l.Items)
			})
			return nil
		case "get":
			if len(rest) != 1 {
				return fmt.Errorf("projects get: expected exactly one project id or name")
			}
			raw, err := client.GetProject(rest[0])
			if err != nil {
				return err
			}
			ctx.finish(raw, func() { printJSON(ctx.Stdout, raw) })
			return nil
		case "patch":
			f := subFlags(ctx, "projects patch")
			// -repos is the task-repo inventory as an EXPLICIT FULL
			// REPLACEMENT (the wire face's semantics): omit to leave
			// unchanged, -repos "" clears, and every spelling is
			// name=url pairs, comma-separated.
			repos := f.String("repos", "", "task-repo inventory (explicit full replacement): name=url[,name=url...]")
			ids, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(ids) != 1 {
				return fmt.Errorf("projects patch: expected one project id or name")
			}
			req := aihubclient.ProjectPatchRequest{}
			if flagChanged(f, "repos") {
				refs, perr := parseRepoRefs(*repos)
				if perr != nil {
					return fmt.Errorf("projects patch: %v", perr)
				}
				req.Repos = &refs
			}
			raw, err := client.PatchProject(ids[0], req)
			if err != nil {
				return err
			}
			ctx.finishLine(raw, "project %s updated\n", ids[0])
			return nil
		case "members":
			return projectsMembers(ctx, client, rest)
		case "deactivate", "restore":
			if len(rest) != 1 {
				return fmt.Errorf("projects %s: expected one project id or name", sub)
			}
			var (
				raw json.RawMessage
				err error
			)
			if sub == "deactivate" {
				raw, err = client.DeactivateProject(rest[0])
			} else {
				raw, err = client.RestoreProject(rest[0])
			}
			if err != nil {
				return err
			}
			// The reversible state door needs no confirmation (only the hard
			// delete confirms); the report line names what moved.
			now := "deactivated"
			if sub == "restore" {
				now = "restored"
			}
			ctx.finishLine(raw, "%s project %s\n", now, rest[0])
			return nil
		case "delete":
			f := subFlags(ctx, "projects delete")
			yes := f.Bool("yes", false, "delete without the typed-name confirmation")
			ids, err := parseCommandArgs(f, rest)
			if err != nil {
				return err
			}
			if len(ids) != 1 {
				return fmt.Errorf("projects delete: expected exactly one project id or name")
			}
			return projectsDelete(ctx, client, ids[0], *yes)
		default:
			return fmt.Errorf("projects: unknown action %q", sub)
		}
	},
}

// stdinIsTerminal answers whether r is an interactive terminal (a
// tty) — NOT merely a char device: /dev/null is one of those and is,
// by spec, the outright refusal. A package var so tests can drive both
// faces (no pty harness exists in a test run; a piped stdin is, by
// spec, the refusal too).
var stdinIsTerminal = func(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	return termiosOK(f)
}

// projectsDelete runs the project hard delete (DELETE
// /api/v1/projects/{id}, its CLI face). --yes
// deletes without prompting; a terminal first prints the dry-run
// preview (project name, work-item count — the server's dry run IS
// the terminal check) and requires typing the project name, and a
// wrong name cancels with no write. Without --yes on a non-TTY stdin
// it refuses naming the escape hatch and performs no request at all.
// The preview and the prompt go to stderr, so stdout carries only the
// result (the raw body under --json).
func projectsDelete(ctx *Context, client *aihubclient.Client, idOrName string, yes bool) error {
	if !yes && !stdinIsTerminal(ctx.Stdin) {
		return fmt.Errorf("projects delete: stdin is not a terminal and --yes was not given (the delete is irreversible; re-run with --yes, after `pf backup` — the backup does not include the git repos)")
	}
	if !yes {
		// The dry run: the server's checks answer the preview, and a
		// typed refusal renders with no prompt and no write.
		raw, err := client.DeleteProject(idOrName, true)
		if err != nil {
			return err
		}
		var res api.ProjectDeleteResult
		if err := json.Unmarshal(raw, &res); err != nil {
			return err
		}
		fmt.Fprintf(ctx.Stderr, "project %s (%s): %d work item(s), terminal check: passed\n",
			res.Name, res.ID, res.WorkItems)
		fmt.Fprintf(ctx.Stderr, "the delete is irreversible and takes no automatic backup: run `pf backup` first (it does not include the git repos)\n")
		fmt.Fprintf(ctx.Stderr, "type the project name to confirm: ")
		line, rerr := bufio.NewReader(ctx.Stdin).ReadString('\n')
		if rerr != nil && rerr != io.EOF {
			return fmt.Errorf("projects delete: %v", rerr)
		}
		if answer := strings.TrimSpace(line); answer != res.Name {
			return fmt.Errorf("projects delete: canceled (%q does not name the project %q)", answer, res.Name)
		}
	}
	raw, err := client.DeleteProject(idOrName, false)
	if err != nil {
		return err
	}
	ctx.finish(raw, func() {
		var res api.ProjectDeleteResult
		if json.Unmarshal(raw, &res) == nil {
			fmt.Fprintf(ctx.Stdout, "deleted project %s (%s), %d work item(s)\n", res.Name, res.ID, res.WorkItems)
		}
	})
	return nil
}

// projectsMembers handles `pf projects members list|add|set-role|remove
// ...`: list reads the project (GET), the writes map onto the M3 project
// PATCH (members upsert / remove_members).
func projectsMembers(ctx *Context, client *aihubclient.Client, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("projects members: expected list|add|set-role|remove")
	}
	sub, rest := args[0], args[1:]
	switch sub {
	case "list":
		if len(rest) != 1 {
			return fmt.Errorf("projects members list: expected exactly one project id or name")
		}
		raw, err := client.GetProject(rest[0])
		if err != nil {
			return err
		}
		var p api.Project
		if err := json.Unmarshal(raw, &p); err != nil {
			return fmt.Errorf("projects members list: decode the project: %v", err)
		}
		// --json: the project's membership rows in the list envelope every
		// list answers ({items, total}), each row as the server sent it.
		out, err := json.Marshal(api.ListResponse[api.ProjectMember]{Items: p.Members, Total: len(p.Members)})
		if err != nil {
			return err
		}
		ctx.finish(out, func() { renderProjectMembers(ctx.Stdout, p.Members) })
		return nil
	case "add", "set-role":
		f := subFlags(ctx, "projects members "+sub)
		user := f.String("user", "", "user id (required)")
		role := f.String("role", "writer", "viewer|writer|maintainer")
		ids, err := parseCommandArgs(f, rest)
		if err != nil {
			return err
		}
		if len(ids) != 1 || *user == "" || (sub == "set-role" && !flagChanged(f, "role")) {
			return fmt.Errorf("projects members %s: expected <id-or-name> --user U --role R", sub)
		}
		switch *role {
		case "viewer", "writer", "maintainer":
		default:
			return fmt.Errorf("projects members %s: --role must be viewer|writer|maintainer", sub)
		}
		if sub == "set-role" {
			// set-role changes an existing member only: the PATCH upsert
			// would add a non-member, so the current rows are read first.
			if err := requireProjectMember(client, ids[0], *user); err != nil {
				return err
			}
		}
		members := []aihubclient.ProjectMember{{UserID: *user, Role: *role}}
		raw, err := client.PatchProject(ids[0], aihubclient.ProjectPatchRequest{Members: &members})
		if err != nil {
			return err
		}
		if sub == "set-role" {
			ctx.finishLine(raw, "member %s on %s is now %s\n", *user, ids[0], *role)
		} else {
			ctx.finishLine(raw, "member %s upserted on %s as %s\n", *user, ids[0], *role)
		}
		return nil
	case "remove", "rm":
		f := subFlags(ctx, "projects members remove")
		var users stringList
		f.Var(&users, "user", "user id to remove (repeatable)")
		ids, err := parseCommandArgs(f, rest)
		if err != nil {
			return err
		}
		if len(ids) != 1 || len(users) == 0 {
			return fmt.Errorf("projects members remove: expected <id-or-name> --user U [--user U ...]")
		}
		rem := []string(users)
		raw, err := client.PatchProject(ids[0], aihubclient.ProjectPatchRequest{RemoveMembers: &rem})
		if err != nil {
			return err
		}
		ctx.finishLine(raw, "removed from %s: %s\n", ids[0], strings.Join(rem, ","))
		return nil
	default:
		return fmt.Errorf("projects members: unknown action %q", sub)
	}
}

// requireProjectMember answers nil when userID is a member of the
// project, else the refusal naming `members add` (set-role's check).
func requireProjectMember(client *aihubclient.Client, project, userID string) error {
	raw, err := client.GetProject(project)
	if err != nil {
		return err
	}
	var p api.Project
	if err := json.Unmarshal(raw, &p); err != nil {
		return fmt.Errorf("projects members set-role: decode the project: %v", err)
	}
	for _, m := range p.Members {
		if m.UserID == userID {
			return nil
		}
	}
	return fmt.Errorf("projects members set-role: %s is not a member of %s (add them with `pf projects members add`)", userID, project)
}

// ---------------------------------------------------------------------------
// backup (M4)
// ---------------------------------------------------------------------------

var cmdBackup = &Command{
	Name:    "backup",
	Group:   GroupMgmt,
	Summary: "Write a database snapshot on the server (M4, admin only; every memory, no git repos)",
	Usage: "pf backup\n" +
		"  Writes a consistent snapshot of the database (VACUUM INTO) under the server's data dir backups/, on the same disk.\n" +
		"  Memories live in the database, so it holds every memory; it does NOT include the git repos (git/).\n" +
		"  For a full backup use the backup steps of .polyforge/deploy.sh, or copy the whole data dir.",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		raw, err := ctx.aihub().Backup()
		if err != nil {
			return err
		}
		finishOrRaw(ctx, raw, func(resp *struct {
			Backup string `json:"backup"`
		}) bool {
			fmt.Fprintf(ctx.Stdout, "snapshot written: %s\n", resp.Backup)
			return true
		})
		return nil
	},
}

// ---------------------------------------------------------------------------
// machines (M3 heartbeat wiring) — the machines liveness read
// face; the operator half of GET /api/v1/machines (admin).

var cmdMachines = &Command{
	Name:    "machines",
	Group:   GroupMgmt,
	Summary: "Machine identity/liveness face (M3, admin only; rekey is admin-only)",
	Usage: "pf machines list\n" +
		"pf machines rekey <machine> [--public-key <base64> | --key-file <path>]\n\n" +
		"Requires an admin credential. rekey without a key source reads the local\n" +
		"<data-dir>/machine-key seed and rebinds its public half.",
	Setup: func(fs *flag.FlagSet) {},
	Run: func(ctx *Context, fs *flag.FlagSet, args []string) error {
		if len(args) == 0 {
			return fmt.Errorf("machines: expected list|rekey")
		}
		switch args[0] {
		case "list":
			if len(args) != 1 {
				return fmt.Errorf("machines list: no arguments")
			}
			raw, err := ctx.aihub().ListMachinesRaw()
			if err != nil {
				return err
			}
			finishAs(ctx, raw, func(out *aihubclient.MachinesList) {
				renderMachines(ctx.Stdout, out)
			})
			return nil
		case "rekey":
			f := subFlags(ctx, "machines rekey")
			pub := f.String("public-key", "", "base64 Ed25519 public key")
			keyFile := f.String("key-file", "", "file carrying the hex seed or a base64 key")
			rest, err := parseCommandArgs(f, args[1:])
			if err != nil {
				return err
			}
			if len(rest) != 1 {
				return fmt.Errorf("machines rekey: expected exactly one machine id")
			}
			if *pub != "" && *keyFile != "" {
				return fmt.Errorf("machines rekey: --public-key and --key-file are exclusive")
			}
			key := *pub
			source := "--public-key"
			if key == "" {
				path := *keyFile
				source = path
				if path == "" {
					home, _ := os.UserHomeDir()
					path = filepath.Join(DataDir(home), "machine-key")
				}
				key, err = publicKeyFromFile(path)
				if err != nil {
					return fmt.Errorf("machines rekey: %v", err)
				}
			}
			raw, err := ctx.aihub().RekeyMachine(rest[0], key)
			if err != nil {
				return err
			}
			ctx.finishLine(raw, "machine %s rebound to the public key from %s\n", rest[0], source)
			return nil
		default:
			return fmt.Errorf("machines: unknown action %q", args[0])
		}
	},
}

// publicKeyFromFile answers the base64 public half of a machine key file
// (the daemon's 32-byte hex seed, or a base64 raw seed/public/private key).
func publicKeyFromFile(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", path, err)
	}
	text := strings.TrimSpace(string(raw))
	if seed, herr := hex.DecodeString(text); herr == nil && len(seed) == ed25519.SeedSize {
		return base64.StdEncoding.EncodeToString(ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)), nil
	}
	if b, berr := base64.StdEncoding.DecodeString(text); berr == nil {
		switch len(b) {
		case ed25519.SeedSize: // a raw seed and a raw public key are both 32 bytes
			return base64.StdEncoding.EncodeToString(ed25519.NewKeyFromSeed(b).Public().(ed25519.PublicKey)), nil
		case ed25519.PrivateKeySize:
			return base64.StdEncoding.EncodeToString(ed25519.PrivateKey(b).Public().(ed25519.PublicKey)), nil
		}
	}
	return "", fmt.Errorf("%s carries neither a 32-byte hex seed nor a base64 key", path)
}
