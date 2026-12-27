// carries: .polyforge/deploy.sh

package test

// Fake-environment tests for .polyforge/deploy.sh's server mode:
// `deploy.sh v<version> --on-server --package <dir>`, run ON the AIHub's server
// (by the Mac app's 「升级…」, from the unpacked deploy package). Nothing is
// reached over ssh: the deploy's configuration comes from the running aihub
// container (its compose labels, its /data mount, its published 8080), the image
// from the package's archive (image.tar.zst, checked against package.json's
// imageId before anything changes, loaded and tagged by that ID), the upgrade
// SQL from the package's sql/<version>/ dirs, and the backup stays on the server
// (no off-host copy). The fakes are deploy_image_test.go's (docker, curl, pf) on
// the "server" side; ssh and scp fail the case when called.

import (
	"archive/tar"
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const pkgImageHex = "5a8650d19ea14f5672f32423f42238df40938896301207a380e6f4174e431ae4"
const pkgManifestHex = "aff531e2a4d087a752d65d72580e6470750a5b655863fb9098b30f42f1665e5a"

// noSSH stands for ssh and scp in server mode: any call is a failure the case reports.
const noSSH = "#!/bin/sh\necho \"$0 $*\" >> \"$FAKE_W/log-nossh\"\nexit 97\n"

type pkgWorld struct {
	*deployWorld
	pkg string // the unpacked deploy package (the run's cwd and --package)
}

// pkgArchive writes the package's image.tar.zst: a docker-format tar whose
// index.json names `manifests` manifest digests (each with its manifest blob,
// whose config is configHex), whose manifest.json names the config blob
// configHex and the release run's tag, and whose fake.txt tells the fake docker
// the image's /aihub version and layout.
func pkgArchive(t *testing.T, path, configHex, version string, manifests ...string) {
	t.Helper()
	pkgArchiveChained(t, path, configHex, configHex, version, manifests...)
}

// pkgArchiveChained: pkgArchive whose manifest blobs name blobConfigHex as their
// config (another image than manifest.json's when it differs).
func pkgArchiveChained(t *testing.T, path, configHex, blobConfigHex, version string, manifests ...string) {
	t.Helper()
	var idx []map[string]string
	files := []struct{ name, body string }{}
	for _, m := range manifests {
		idx = append(idx, map[string]string{"mediaType": "application/vnd.oci.image.manifest.v1+json", "digest": "sha256:" + m})
		blob, _ := json.Marshal(map[string]any{"schemaVersion": 2, "config": map[string]string{"digest": "sha256:" + blobConfigHex}})
		files = append(files, struct{ name, body string }{"blobs/sha256/" + m, string(blob)})
	}
	index, _ := json.Marshal(map[string]any{"schemaVersion": 2, "manifests": idx})
	manifest, _ := json.Marshal([]map[string]any{{"Config": "blobs/sha256/" + configHex, "RepoTags": []string{"pf286-rc1-aihub:amd64"}, "Layers": []string{}}})
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	files = append(files, struct{ name, body string }{"index.json", string(index)}, struct{ name, body string }{"manifest.json", string(manifest)},
		struct{ name, body string }{"fake.txt", version + "\naihub\n"})
	for _, f := range files {
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(f.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("zstd", "-q", "-f", "-o", path)
	cmd.Stdin = &b
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("zstd: %v\n%s", err, out)
	}
}

// newPkgWorld: the server runs oldVer (deploy_image_test.go's world); the deploy
// package of newVer is unpacked in <w>/pkg the way the Mac app's start script
// leaves it (deploy.sh, sql/, image.tar.zst, package.json); sqls are its sql dirs.
func newPkgWorld(t *testing.T, oldVer, newVer string, sqls ...sqlVer) *pkgWorld {
	t.Helper()
	if _, err := exec.LookPath("zstd"); err != nil {
		t.Skip("zstd not available")
	}
	d := &pkgWorld{deployWorld: newDeployWorld(t, oldVer)}
	wf(t, filepath.Join(d.w, "bin", "ssh"), noSSH, 0o755)
	wf(t, filepath.Join(d.w, "bin", "scp"), noSSH, 0o755)
	data := filepath.Join(d.w, "srv", "data", "aihub")
	compose := filepath.Join(d.w, "srv", "compose", "docker-compose.yml")
	inspect, _ := json.Marshal([]map[string]any{{
		"Name": "/aihub",
		"Config": map[string]any{"Labels": map[string]string{
			"com.docker.compose.project":              "aihub-app",
			"com.docker.compose.project.config_files": compose,
			"com.docker.compose.project.working_dir":  filepath.Dir(compose),
			"com.docker.compose.service":              "aihub",
		}},
		"Mounts":          []map[string]string{{"Type": "bind", "Source": data, "Destination": "/data"}},
		"NetworkSettings": map[string]any{"Ports": map[string]any{"8080/tcp": []map[string]string{{"HostIp": "0.0.0.0", "HostPort": "8080"}}}},
	}})
	wf(t, filepath.Join(d.w, "dk-server", "inspect.json"), string(inspect), 0o644)
	d.pkg = filepath.Join(d.w, "pkg")
	b, err := os.ReadFile(filepath.Join("..", ".polyforge", "deploy.sh"))
	if err != nil {
		t.Fatal(err)
	}
	wf(t, filepath.Join(d.pkg, "deploy.sh"), string(b), 0o755)
	wf(t, filepath.Join(d.pkg, "docker-compose.yml"), "services: {}\n", 0o644)
	if err := os.MkdirAll(filepath.Join(d.pkg, "sql"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, v := range sqls {
		dir := filepath.Join(d.pkg, "sql", v.ver)
		wf(t, filepath.Join(dir, "upgrade.sql"), v.upgrade, 0o644)
		wf(t, filepath.Join(dir, "rollback.sql"), v.rollback, 0o644)
		wf(t, filepath.Join(dir, "probe.sql"), v.probe, 0o644)
	}
	pkgArchive(t, filepath.Join(d.pkg, "image.tar.zst"), pkgImageHex, newVer, pkgManifestHex)
	d.packageJSON(strings.TrimPrefix(newVer, "v"), "amd64", "sha256:"+pkgImageHex)
	// the versions a server may run (the release kit writes them): the running and the new version among them
	wf(t, filepath.Join(d.pkg, "released-versions"), oldVer+"\n"+newVer+"\n", 0o644)
	d.seal()
	// the server's own environment: no deploy configuration, no ssh target -
	// only what the Mac app's start script passes (AIHUB_CONTAINER)
	d.env = append(withoutEnv(d.env, "AIHUB_HOST", "AIHUB_DATA", "COMPOSE_FILE", "COMPOSE_PROJECT", "DEPLOY_LOCK_FILE", "BACKUP_ROOT", "DEPLOY_REMOTE_IS"),
		"FAKE_SIDE=server", "AIHUB_CONTAINER=aihub")
	return d
}

// seal writes sql/SHA256SUMS over the package's sql/ (what the release kit's
// aihub_kit writes): one "<sha256>  <version>/<file>" line per file, by name.
func (d *pkgWorld) seal() {
	d.t.Helper()
	cmd := exec.Command("sh", "-c", "find . -type f ! -path ./SHA256SUMS | sed 's|^\\./||' | LC_ALL=C sort | xargs -r sha256sum")
	cmd.Dir = filepath.Join(d.pkg, "sql")
	out, err := cmd.Output()
	if err != nil {
		d.t.Fatalf("seal: %v", err)
	}
	wf(d.t, filepath.Join(d.pkg, "sql", "SHA256SUMS"), string(out), 0o644)
}

// setInspect rewrites the server container's inspect JSON with change applied.
func (d *pkgWorld) setInspect(change func(c map[string]any)) {
	d.t.Helper()
	f := filepath.Join(d.w, "dk-server", "inspect.json")
	b, err := os.ReadFile(f)
	if err != nil {
		d.t.Fatal(err)
	}
	var cs []map[string]any
	if err := json.Unmarshal(b, &cs); err != nil {
		d.t.Fatal(err)
	}
	change(cs[0])
	out, _ := json.Marshal(cs)
	wf(d.t, f, string(out), 0o644)
}

func (d *pkgWorld) packageJSON(version, arch, imageID string, manifestDigest ...string) {
	md := "sha256:" + pkgManifestHex
	if len(manifestDigest) > 0 {
		md = manifestDigest[0]
	}
	b, _ := json.Marshal(map[string]string{"version": version, "arch": arch, "imageId": imageID,
		"manifestDigest": md, "archive": "image.tar.zst"})
	wf(d.t, filepath.Join(d.pkg, "package.json"), string(b)+"\n", 0o644)
}

// runPkg runs the package's deploy.sh from the package dir, as the start script does.
func (d *pkgWorld) runPkg(args ...string) (string, error) {
	cmd := exec.Command("sh", append([]string{"./deploy.sh"}, args...)...)
	cmd.Dir = d.pkg
	cmd.Env = d.env
	var b bytes.Buffer
	cmd.Stdout, cmd.Stderr = &b, &b
	err := cmd.Run()
	return b.String(), err
}

func (d *pkgWorld) upgradeArgs(tag string) []string {
	return []string{tag, "--on-server", "--package", d.pkg, "--confirm", tag}
}

// assertNoSSH: server mode never calls ssh or scp.
func (d *pkgWorld) assertNoSSH() {
	d.t.Helper()
	if l := d.logOf("log-nossh"); l != "" {
		d.t.Errorf("server mode called ssh/scp:\n%s", l)
	}
}

func (d *pkgWorld) backups() []string {
	m, _ := filepath.Glob(filepath.Join(d.w, "srv", "data", "aihub-backup-*"))
	return m
}

// deployPlan answers the run's @plan<TAB>key<TAB>value lines as a map.
func deployPlan(out string) map[string]string {
	p := map[string]string{}
	for _, ln := range strings.Split(out, "\n") {
		if f := strings.SplitN(ln, "\t", 3); len(f) == 3 && f[0] == "@plan" {
			p[f[1]] = f[2]
		}
	}
	return p
}

// TestDeployPackageUpgrade: a real upgrade on the server from the package:
// the archive is loaded, its image tagged by the package's imageId (never by the
// release run's name in the archive, which is dropped), the compose file
// swapped, the backup kept and verified on the server only, the lock taken
// on <compose dir>/.deploy.lock, and ssh never used.
func TestDeployPackageUpgrade(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if err != nil {
		t.Fatalf("server-mode upgrade failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"package: v0.3.0-rc.1 amd64, image sha256:" + pkgImageHex,
		"== step 5: ", "no off-host copy (--on-server)",
		"container running, version v0.3.0-rc.1", "deployed=v0.3.0-rc.1 previous=v0.3.0-dev.31",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	dl := d.logOf("log-docker")
	iLoad := strings.Index(dl, "server docker load")
	iTag := strings.Index(dl, "server docker tag sha256:"+pkgImageHex+" polyforge/aihub:v0.3.0-rc.1")
	iUp := strings.Index(dl, " up -d --no-deps aihub")
	if !(iLoad >= 0 && iLoad < iTag && iTag < iUp) {
		t.Errorf("want load -> tag by ID -> compose up, got load=%d tag=%d up=%d\n%s", iLoad, iTag, iUp, dl)
	}
	if !strings.Contains(dl, "server docker rmi pf286-rc1-aihub:amd64") {
		t.Errorf("the archive's release-run tag must be dropped:\n%s", dl)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-rc.1") {
		t.Errorf("compose not swapped:\n%s", d.composeText())
	}
	b := d.backups()
	if len(b) != 1 {
		t.Fatalf("want one server backup, got %v", b)
	}
	if _, err := os.Stat(filepath.Join(b[0], ".verified")); err != nil {
		t.Errorf("the server backup is not marked verified: %v", err)
	}
	if _, err := os.Stat(filepath.Join(d.w, "backups")); err == nil {
		t.Errorf("server mode made an off-host (BACKUP_ROOT) copy")
	}
	if _, err := os.Stat(filepath.Join(d.w, "srv", "compose", ".deploy.lock")); err != nil {
		t.Errorf("the lock file <compose dir>/.deploy.lock was never taken: %v", err)
	}
	d.assertNoSSH()
}

// TestDeployPackageContainerdImageStore: a server whose Docker uses the
// containerd image store (Docker 29's default for a new install) names a loaded
// image by its manifest digest, not its config digest: the image is found by
// package.json's manifestDigest (step 0 bound it to the archive) and tagged.
func TestDeployPackageContainerdImageStore(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	d.env = append(d.env, "FAKE_CONTAINERD_STORE=1")
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if err != nil || !strings.Contains(out, "deployed=v0.3.0-rc.1 previous=v0.3.0-dev.31") {
		t.Fatalf("upgrade on a containerd image store failed: %v\n%s", err, out)
	}
	if !strings.Contains(d.logOf("log-docker"), "server docker tag sha256:"+pkgManifestHex+" polyforge/aihub:v0.3.0-rc.1") {
		t.Errorf("want the image tagged by its manifest digest:\n%s", d.logOf("log-docker"))
	}
}

// TestDeployPackageDryRunIsReadOnly: the drill changes nothing on the server
// and prints the plan the page shows (@plan from, to, sql, backup, prune).
func TestDeployPackageDryRunIsReadOnly(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	out, err := d.runPkg("v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run")
	if err != nil {
		t.Fatalf("drill failed: %v\n%s", err, out)
	}
	p := deployPlan(out)
	want := map[string]string{"from": "v0.3.0-dev.31", "to": "v0.3.0-rc.1", "sql": "none", "prune": "none"}
	for k, v := range want {
		if p[k] != v {
			t.Errorf("@plan %s = %q, want %q\n%s", k, p[k], v, out)
		}
	}
	if !strings.Contains(p["backup"], filepath.Join(d.w, "srv", "data", "aihub-backup-v0.3.0-dev.31-")) || !strings.Contains(p["backup"], "this server only") {
		t.Errorf("@plan backup = %q: want the server backup dir, on this server only\n%s", p["backup"], out)
	}
	d.assertNothingMutated("v0.3.0-dev.31")
	if len(d.backups()) != 0 {
		t.Errorf("the drill made a backup: %v", d.backups())
	}
	if _, err := os.Stat(filepath.Join(d.w, "srv", "compose", ".deploy.lock")); err == nil {
		t.Errorf("the drill took the lock")
	}
	d.assertNoSSH()
}

// TestDeployPackageRefusesBadPackage: a package whose archive is not the image
// package.json names, whose version is not the one asked for, whose arch is not
// the server's, or whose archive names two images is refused in step 0 with
// nothing changed.
func TestDeployPackageRefusesBadPackage(t *testing.T) {
	for _, c := range []struct {
		name, want string
		bend       func(d *pkgWorld)
	}{
		{"other image ID", "is not image sha256:" + pkgManifestHex, func(d *pkgWorld) {
			d.packageJSON("0.3.0-rc.1", "amd64", "sha256:"+pkgManifestHex)
		}},
		{"other version", "package.json says version 0.3.0-rc.2", func(d *pkgWorld) {
			d.packageJSON("0.3.0-rc.2", "amd64", "sha256:"+pkgImageHex)
		}},
		{"other arch", "package.json says arch arm64", func(d *pkgWorld) {
			d.packageJSON("0.3.0-rc.1", "arm64", "sha256:"+pkgImageHex)
		}},
		{"other manifest digest", "names manifest sha256:" + pkgManifestHex + ", not sha256:" + pkgImageHex, func(d *pkgWorld) {
			d.packageJSON("0.3.0-rc.1", "amd64", "sha256:"+pkgImageHex, "sha256:"+pkgImageHex)
		}},
		{"two images", "index.json does not name one image", func(d *pkgWorld) {
			pkgArchive(d.t, filepath.Join(d.pkg, "image.tar.zst"), pkgImageHex, "v0.3.0-rc.1", pkgManifestHex, pkgImageHex)
		}},
		{"the manifest has another config", "manifest sha256:" + pkgManifestHex + " has config sha256:" + pkgManifestHex + ", not sha256:" + pkgImageHex, func(d *pkgWorld) {
			pkgArchiveChained(d.t, filepath.Join(d.pkg, "image.tar.zst"), pkgImageHex, pkgManifestHex, "v0.3.0-rc.1", pkgManifestHex)
		}},
		{"no archive", "image.tar.zst", func(d *pkgWorld) {
			if err := os.Remove(filepath.Join(d.pkg, "image.tar.zst")); err != nil {
				d.t.Fatal(err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
			c.bend(d)
			out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
			if exitCode(err) != 1 || !strings.Contains(out, "FAILED at step 0") || !strings.Contains(out, c.want) {
				t.Fatalf("want exit 1, a step-0 refusal naming %q; got %v\n%s", c.want, err, out)
			}
			d.assertNothingMutated("v0.3.0-dev.31")
			if len(d.backups()) != 0 {
				t.Errorf("a refused run made a backup: %v", d.backups())
			}
		})
	}
}

// TestDeployPackageWrongVersionInImageStopsBeforeWindow: the loaded image's
// /aihub answers another version - refused after the load, before the switch
// window: the service never stopped (exit 1).
func TestDeployPackageWrongVersionInImageStopsBeforeWindow(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	pkgArchive(t, filepath.Join(d.pkg, "image.tar.zst"), pkgImageHex, "v0.3.0-rc.0", pkgManifestHex)
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 1 || !strings.Contains(out, "does not report v0.3.0-rc.1") || !strings.Contains(out, "never interrupted") {
		t.Fatalf("want exit 1 before the window, got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.31") || strings.Contains(d.logOf("log-docker"), " up -d") {
		t.Errorf("the service was touched:\n%s\n%s", d.composeText(), d.logOf("log-docker"))
	}
}

// TestDeployPackageFailedNewVersionRollsBack: the new container never comes up
// - the auto-rollback puts the old image back and verifies it (exit 10).
func TestDeployPackageFailedNewVersionRollsBack(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v0.3.0-rc.1")
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 10 || !strings.Contains(out, "deployed=ROLLED_BACK previous=v0.3.0-dev.31 attempted=v0.3.0-rc.1") {
		t.Fatalf("want exit 10 + ROLLED_BACK, got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.31") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
	if strings.Contains(out, "ssh ") {
		t.Errorf("server-mode rollback text must not tell to ssh anywhere:\n%s", out)
	}
	d.assertNoSSH()
}

// TestDeployPackageSQLFromPackage: the upgrade SQL comes from the package's
// sql/<version>/ (the target's frozen tree; no git on the server): a dir after
// the running version is applied in the window when its probe says so.
func TestDeployPackageSQLFromPackage(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1", sqlVer{"v0.3.0",
		"ALTER TABLE projects DROP COLUMN col_a;\n", "ALTER TABLE projects ADD COLUMN col_a TEXT;\n", colProbe("col_a")})
	py := "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('ALTER TABLE projects ADD COLUMN col_a TEXT')\nc.commit()"
	if o, err := exec.Command("python3", "-I", "-c", py, d.dbPath()).CombinedOutput(); err != nil {
		t.Fatalf("old-shape fixture: %v\n%s", err, o)
	}
	dry, err := d.runPkg("v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run")
	if err != nil || deployPlan(dry)["sql"] != "v0.3.0 (candidate; its probe decides at upgrade time)" {
		t.Fatalf("drill: want @plan sql naming the package's v0.3.0, got %v %q\n%s", err, deployPlan(dry)["sql"], dry)
	}
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if err != nil {
		t.Fatalf("upgrade failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL of v0.3.0 applied") || dbHasCol(t, d.dbPath(), "col_a") {
		t.Errorf("the package's v0.3.0 upgrade SQL was not applied\n%s", out)
	}
	if left := stagingLeft(d.deployWorld); len(left) != 0 {
		t.Errorf("SQL staging left behind: %v", left)
	}
	d.assertNoSSH()
}

// TestDeployPackageLockHeld: another deploy (the command line one included)
// holds <compose dir>/.deploy.lock - exit 3, nothing changed.
func TestDeployPackageLockHeld(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	// one process holds the lock (flock(2), what flock(1) takes), so killing it leaves nothing behind
	holder := exec.Command("python3", "-I", "-c", "import fcntl, sys, time\nf = open(sys.argv[1], 'a')\nfcntl.flock(f, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(30)",
		filepath.Join(d.w, "srv", "compose", ".deploy.lock"))
	held, err := holder.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Process.Kill(); _ = holder.Wait() }()
	if line, _ := bufio.NewReader(held).ReadString('\n'); line != "held\n" {
		t.Fatalf("the lock holder did not take the lock: %q", line)
	}
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 3 || !strings.Contains(out, "LOCK HELD") {
		t.Fatalf("want exit 3 LOCK HELD, got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.31") {
		t.Errorf("compose changed:\n%s", d.composeText())
	}
}

// TestDeployPackageKilledBeforeBackupRerunSucceeds: kill -9 while step 2 runs
// (lock held, nothing changed yet): the kernel drops the lock with the dead
// process, the service is untouched, and the same command run again upgrades.
func TestDeployPackageKilledBeforeBackupRerunSucceeds(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	cmd := exec.Command("sh", append([]string{"./deploy.sh"}, d.upgradeArgs("v0.3.0-rc.1")...)...)
	cmd.Dir = d.pkg
	cmd.Env = append(d.env, "FAKE_KILL9_ON_CP=1")
	var b bytes.Buffer
	cmd.Stdout, cmd.Stderr = &b, &b
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	wf(t, filepath.Join(d.w, "deploypid"), fmt.Sprint(cmd.Process.Pid), 0o644)
	if err := cmd.Wait(); exitCode(err) != -1 {
		t.Fatalf("want the deploy killed by SIGKILL, got %v\n%s", err, b.String())
	}
	free := false
	for i := 0; i < 50 && !free; i++ {
		free = exec.Command("flock", "-n", filepath.Join(d.w, "srv", "compose", ".deploy.lock"), "true").Run() == nil
		if !free {
			_ = exec.Command("sleep", "0.1").Run()
		}
	}
	if !free {
		t.Fatalf("the lock outlived the killed deploy")
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.31") {
		t.Errorf("compose changed by the killed run:\n%s", d.composeText())
	}
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if err != nil || !strings.Contains(out, "deployed=v0.3.0-rc.1 previous=v0.3.0-dev.31") {
		t.Fatalf("the re-run must upgrade, got %v\n%s", err, out)
	}
}

// TestDeployPackageUsage: --on-server and --package go together, server mode
// only upgrades (no --force, no --preflight).
func TestDeployPackageUsage(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"v0.3.0-rc.1", "--on-server", "--dry-run"}, "--on-server needs --package"},
		{[]string{"v0.3.0-rc.1", "--package", d.pkg, "--dry-run"}, "--package needs --on-server"},
		{[]string{"v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run", "--force"}, "--on-server only upgrades"},
		{[]string{"v0.3.0-rc.1", "--on-server", "--package", filepath.Join(d.w, "nope"), "--dry-run"}, "is not a directory"},
	} {
		out, err := d.runPkg(c.args...)
		if exitCode(err) != 2 || !strings.Contains(out, c.want) {
			t.Errorf("%v: want exit 2 naming %q, got %v\n%s", c.args, c.want, err, out)
		}
	}
	d.assertNothingMutated("v0.3.0-dev.31")
}

// TestDeployLockFileIsComposeDir: the command line deploy and the Mac app's
// server mode share one lock, <compose dir>/.deploy.lock: a deploy
// configuration naming another file is refused before any work.
func TestDeployLockFileIsComposeDir(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	d.env = append(withoutEnv(d.env, "DEPLOY_LOCK_FILE"), "DEPLOY_LOCK_FILE="+filepath.Join(d.w, "srv", "deploy.lock"))
	out, err := d.run("", "v2.3.0", "--dry-run")
	if exitCode(err) != 2 || !strings.Contains(out, "DEPLOY_LOCK_FILE must be "+filepath.Join(d.w, "srv", "compose", ".deploy.lock")) {
		t.Fatalf("want exit 2 naming the compose dir's lock file, got %v\n%s", err, out)
	}
	d.assertNothingMutated("v2.2.1")
}

// TestDeployDryRunPrintsPlanLines: the command line drill prints the same
// machine-readable plan lines.
func TestDeployDryRunPrintsPlanLines(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	p := deployPlan(out)
	if p["from"] != "v2.2.1" || p["to"] != "v2.3.0" || p["prune"] != "none" || !strings.Contains(p["backup"], filepath.Join(d.w, "backups")) {
		t.Errorf("plan lines %v\n%s", p, out)
	}
}

// TestDeployPackageRefusesUnsealedSQL (review 1 and 2): the package's sql/ must
// be there and exactly what its SHA256SUMS (written by the release kit) names -
// a missing sql/, a missing SHA256SUMS, an edited file or an extra one is
// refused in step 0 with nothing changed; never read as "no upgrade SQL".
func TestDeployPackageRefusesUnsealedSQL(t *testing.T) {
	v030 := sqlVer{"v0.3.0", "ALTER TABLE projects DROP COLUMN col_a;\n", "ALTER TABLE projects ADD COLUMN col_a TEXT;\n", colProbe("col_a")}
	for _, c := range []struct {
		name, want string
		bend       func(d *pkgWorld)
	}{
		{"no sql dir", "has no sql/ (the target's deploy/sql)", func(d *pkgWorld) { _ = os.RemoveAll(filepath.Join(d.pkg, "sql")) }},
		{"no SHA256SUMS", "has no sql/SHA256SUMS", func(d *pkgWorld) { _ = os.Remove(filepath.Join(d.pkg, "sql", "SHA256SUMS")) }},
		{"edited file", "does not match its SHA256SUMS", func(d *pkgWorld) {
			wf(d.t, filepath.Join(d.pkg, "sql", "v0.3.0", "upgrade.sql"), "ALTER TABLE projects ADD COLUMN col_b TEXT;\n", 0o644)
		}},
		{"extra file", "not in its SHA256SUMS: v0.3.0/extra.sql", func(d *pkgWorld) {
			wf(d.t, filepath.Join(d.pkg, "sql", "v0.3.0", "extra.sql"), "SELECT 1;\n", 0o644)
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1", v030)
			c.bend(d)
			for _, args := range [][]string{{"v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run"}, d.upgradeArgs("v0.3.0-rc.1")} {
				out, err := d.runPkg(args...)
				if exitCode(err) != 1 || !strings.Contains(out, "FAILED at step 0") || !strings.Contains(out, c.want) {
					t.Fatalf("%v: want exit 1, a step-0 refusal naming %q; got %v\n%s", args, c.want, err, out)
				}
			}
			d.assertNothingMutated("v0.3.0-dev.31")
			if len(d.backups()) != 0 {
				t.Errorf("a refused run made a backup: %v", d.backups())
			}
		})
	}
}

// TestDeployPackageRefusesUnreleasedRunningVersion (review suggestion 4): a
// running pre-release the release did not tag (another fork's line, a build
// never released) is refused, as the command line refuses one without its tag.
func TestDeployPackageRefusesUnreleasedRunningVersion(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.32", "v0.3.0-rc.1")
	wf(t, filepath.Join(d.pkg, "released-versions"), "v0.3.0-dev.31\nv0.3.0-rc.1\n", 0o644)
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 1 || !strings.Contains(out, "runs v0.3.0-dev.32, a pre-release the release never tagged") {
		t.Fatalf("want exit 1 naming the unreleased running version, got %v\n%s", err, out)
	}
	d.assertNothingMutated("v0.3.0-dev.32")
}

// TestDeployPackageServerBackupMustMatch (review 3): the server backup is the
// only copy in server mode; when its rows differ from the snapshot's baseline
// the run stops before any change to the service, and the backup is not marked
// verified (retention never counts it).
func TestDeployPackageServerBackupMustMatch(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	realRsync, err := exec.LookPath("rsync")
	if err != nil {
		t.Skip("rsync not available")
	}
	// rsync that, on its second pass into a backup (the catch-up after the
	// snapshot), adds a row to the backup's aihub.db: the backup drifts
	wf(t, filepath.Join(d.w, "bin", "rsync"), "#!/bin/sh\n"+realRsync+" \"$@\" || exit $?\n"+
		"for last; do :; done\ncase \"$last\" in */aihub-backup-*/) ;; *) exit 0 ;; esac\n"+
		"n=$(cat \"$FAKE_W/rsync-passes\" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > \"$FAKE_W/rsync-passes\"\n"+
		"[ $n = 2 ] && python3 -I -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); c.execute(\"insert into projects(id) values (99)\"); c.commit()' \"${last}aihub.db\"\nexit 0\n", 0o755)
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 1 || !strings.Contains(out, "row counts of the server backup differ from the baseline") || !strings.Contains(out, "never interrupted") {
		t.Fatalf("want exit 1 at step 5, the service untouched; got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.31") {
		t.Errorf("compose changed:\n%s", d.composeText())
	}
	b := d.backups()
	if len(b) != 1 {
		t.Fatalf("want the one (unverified) backup, got %v", b)
	}
	if _, err := os.Stat(filepath.Join(b[0], ".verified")); err == nil {
		t.Errorf("a backup that does not match was marked verified")
	}
}

// TestDeployPackageOnlyUpgrades (review 3): the running version again, or an
// older one, is refused in step 0 - server mode has no --force.
func TestDeployPackageOnlyUpgrades(t *testing.T) {
	for _, c := range []struct{ name, old, want string }{
		{"same version", "v0.3.0-rc.1", "v0.3.0-rc.1 is already running (use --force to redeploy it, from the command line: --on-server only upgrades)"},
		{"downgrade", "v0.3.0-rc.2", "v0.3.0-rc.1 is OLDER than the running v0.3.0-rc.2 - a downgrade needs --force on the command line (--on-server only upgrades)"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := newPkgWorld(t, c.old, "v0.3.0-rc.1")
			out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
			if exitCode(err) != 1 || !strings.Contains(out, "FAILED at step 0") || !strings.Contains(out, c.want) {
				t.Fatalf("want exit 1: %q; got %v\n%s", c.want, err, out)
			}
			d.assertNothingMutated(c.old)
			if len(d.backups()) != 0 {
				t.Errorf("a refused run made a backup: %v", d.backups())
			}
		})
	}
}

// TestDeployPackageSQLRolledBackWhenNewVersionFails: the package's upgrade SQL
// ran in the window, then the new version never came up - its rollback.sql runs
// before the old image comes back (exit 10).
func TestDeployPackageSQLRolledBackWhenNewVersionFails(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1", sqlVer{"v0.3.0",
		"ALTER TABLE projects DROP COLUMN col_a;\n", "ALTER TABLE projects ADD COLUMN col_a TEXT;\n", colProbe("col_a")})
	py := "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('ALTER TABLE projects ADD COLUMN col_a TEXT')\nc.commit()"
	if o, err := exec.Command("python3", "-I", "-c", py, d.dbPath()).CombinedOutput(); err != nil {
		t.Fatalf("old-shape fixture: %v\n%s", err, o)
	}
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v0.3.0-rc.1")
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 10 || !strings.Contains(out, "upgrade SQL of v0.3.0 applied") || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.0") {
		t.Fatalf("want the SQL applied, then exit 10 with its rollback.sql run; got %v\n%s", err, out)
	}
	if !dbHasCol(t, d.dbPath(), "col_a") {
		t.Errorf("rollback.sql did not restore col_a")
	}
}

// TestDeployPackageRefusesWhatItCannotDeploySafely (review suggestions 3 and
// 6): /data on a named volume (backups would land in Docker's volume
// directory, removed with the volume) or compose labels that are not plain
// paths are refused before any work.
func TestDeployPackageRefusesWhatItCannotDeploySafely(t *testing.T) {
	for _, c := range []struct {
		name, want string
		bend       func(m map[string]any)
	}{
		{"named volume", "mounts /data from a volume, not a bind mount", func(m map[string]any) {
			m["Mounts"] = []map[string]string{{"Type": "volume", "Source": "/var/lib/docker/volumes/aihub/_data", "Destination": "/data"}}
		}},
		{"compose file with a blank", "not a plain path", func(m map[string]any) {
			m["Config"].(map[string]any)["Labels"].(map[string]any)["com.docker.compose.project.config_files"] = "/srv/aihub app/docker-compose.yml"
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
			d.setInspect(c.bend)
			out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
			if exitCode(err) != 1 || !strings.Contains(out, c.want) {
				t.Fatalf("want exit 1 naming %q, got %v\n%s", c.want, err, out)
			}
			d.assertNothingMutated("v0.3.0-dev.31")
		})
	}
}

// TestDeployPackageBackupKeepFile (review suggestion 5): server mode keeps
// BACKUP_KEEP in <compose dir>/.deploy.keep (all, or a number); without it the
// default 3 applies and the drill names what an upgrade would delete.
func TestDeployPackageBackupKeepFile(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	for _, stamp := range []string{"20261201T000000Z", "20261202T000000Z", "20261203T000000Z"} {
		wf(t, filepath.Join(d.w, "srv", "data", "aihub-backup-v0.3.0-dev.30-"+stamp, ".verified"), "", 0o644)
	}
	out, err := d.runPkg("v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run")
	if err != nil || deployPlan(out)["prune"] != "aihub-backup-v0.3.0-dev.30-20261201T000000Z" {
		t.Fatalf("default keep 3: want the oldest named for deletion, got %v %q\n%s", err, deployPlan(out)["prune"], out)
	}
	wf(t, filepath.Join(d.w, "srv", "compose", ".deploy.keep"), "all\n", 0o644)
	out, err = d.runPkg("v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run")
	if err != nil || deployPlan(out)["prune"] != "none" || !strings.Contains(out, "BACKUP_KEEP=all") {
		t.Fatalf(".deploy.keep all: want nothing deleted, got %v %q\n%s", err, deployPlan(out)["prune"], out)
	}
	wf(t, filepath.Join(d.w, "srv", "compose", ".deploy.keep"), "lots\n", 0o644)
	out, err = d.runPkg("v0.3.0-rc.1", "--on-server", "--package", d.pkg, "--dry-run")
	if exitCode(err) != 2 || !strings.Contains(out, ".deploy.keep") {
		t.Fatalf("a bad .deploy.keep: want exit 2 naming it, got %v\n%s", err, out)
	}
}

// TestDeployPackageIdentitiesChained (review suggestion 1): the manifest
// index.json names must have package.json's imageId as its config, so both
// identities name the same image.
func TestDeployPackageIdentitiesChained(t *testing.T) {
	d := newPkgWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.1")
	pkgArchiveChained(t, filepath.Join(d.pkg, "image.tar.zst"), pkgImageHex, pkgManifestHex, "v0.3.0-rc.1", pkgManifestHex)
	out, err := d.runPkg(d.upgradeArgs("v0.3.0-rc.1")...)
	if exitCode(err) != 1 || !strings.Contains(out, "manifest sha256:"+pkgManifestHex+" has config sha256:"+pkgManifestHex+", not sha256:"+pkgImageHex) {
		t.Fatalf("want exit 1: the manifest's config is not imageId; got %v\n%s", err, out)
	}
	d.assertNothingMutated("v0.3.0-dev.31")
}

// TestDeployLockFileIsTheContainersComposeDir (review suggestion 2): the
// command line's COMPOSE_FILE must be the compose file the running container
// was started from (its compose label), so both modes lock the same file.
func TestDeployLockFileIsTheContainersComposeDir(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	other := filepath.Join(d.w, "elsewhere", "docker-compose.yml")
	wf(t, filepath.Join(d.w, "dk-server", "inspect.json"),
		`[{"Config":{"Labels":{"com.docker.compose.project.config_files":"`+other+`"}}}]`, 0o644)
	out, err := d.run("", "v2.3.0", "--dry-run")
	if exitCode(err) != 1 || !strings.Contains(out, "the container aihub was started from "+other) {
		t.Fatalf("want exit 1 naming the container's compose file, got %v\n%s", err, out)
	}
	d.assertNothingMutated("v2.2.1")
}
