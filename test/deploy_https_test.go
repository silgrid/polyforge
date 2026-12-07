package test

// deploy_https_test.go — the shared AIHub's optional domain (AIHUB_DOMAIN):
// deploy.sh puts a Caddy front (Let's Encrypt certificates, renewed by
// Caddy, kept in a persistent dir beside the compose file) before the
// AIHub, proxying to its service. Step 0 checks from the deploying machine
// that the domain resolves to this server and that 80 and 443 reach it —
// through a throwaway listener the first time, through the running front
// afterwards — and refuses otherwise, the dry-run included. Unset, nothing
// of it runs: the output and the compose file are as before.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const httpsDomain = "aihub.example.com"

// httpsCaddyRef is the Caddy image deploy.sh pins (the host installer's).
const httpsCaddyRef = "docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d"

// httpsWorld: v2.2.1 runs, v2.3.0 is released; the deployer's registry
// holds the pinned Caddy image; AIHUB_DOMAIN is set; the probes answer as
// probe says (FAKE_PROBE, see fakeCurl).
func httpsWorld(t *testing.T, probe string, extra ...string) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	wf(t, filepath.Join(d.w, "registry", strings.NewReplacer("/", "_", ":", "_", "@", "_").Replace(httpsCaddyRef)),
		"sha256:caddyid\ncaddy\n\ncaddy\n", 0o644)
	d.env = append(d.env, append([]string{"AIHUB_DOMAIN=" + httpsDomain, "FAKE_PROBE=" + probe}, extra...)...)
	return d
}

func TestDeployHTTPSFrontFirstEnable(t *testing.T) {
	d := httpsWorld(t, "ok")
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run: %v\n%s", err, out)
	}
	for _, want := range []string{
		"HTTPS preflight: " + httpsDomain + " reaches this server on 80 and 443 (a throwaway listener: no HTTPS front runs yet)",
		"planned HTTPS front (AIHUB_DOMAIN=" + httpsDomain + ";",
		"+  aihub-https:",
		"reverse_proxy aihub:8080",
		"NOTE: the plain :8080 stays open to the outside (AIHUB_PLAIN_PORT=open)",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("dry-run output lacks %q\n%s", want, out)
		}
	}
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("dry-run changed the server's images: %v", m)
	}
	if strings.Contains(d.composeText(), "aihub-https") {
		t.Fatalf("the dry-run edited the compose file:\n%s", d.composeText())
	}

	out, err = d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy: %v\n%s", err, out)
	}
	cf := d.composeText()
	for _, want := range []string{
		"  aihub-https:\n",
		"    image: polyforge/aihub-https:caddy-2.10.2-alpine\n",
		"    container_name: aihub-https\n",
		`    ports: ["80:80", "443:443", "443:443/udp"]`,
		"      - ./Caddyfile:/etc/caddy/Caddyfile:ro\n",
		"      - ./aihub-https/data:/data\n",
		"      - ./aihub-https/config:/config\n",
		"    image: polyforge/aihub:v2.3.0\n",
		"      - \"8080:8080\"\n",
	} {
		if !strings.Contains(cf, want) {
			t.Errorf("compose file lacks %q\n%s", want, cf)
		}
	}
	if i, j := strings.Index(cf, "  other:"), strings.Index(cf, "  aihub-https:"); i < 0 || j < i {
		t.Errorf("the front goes after the existing services:\n%s", cf)
	}
	caddyfile, err := os.ReadFile(filepath.Join(d.w, "srv", "compose", "Caddyfile"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{httpsDomain + " {\n", "\treverse_proxy aihub:8080\n", "/.well-known/polyforge-deploy-probe/*"} {
		if !strings.Contains(string(caddyfile), want) {
			t.Errorf("Caddyfile lacks %q\n%s", want, caddyfile)
		}
	}
	for _, dir := range []string{"aihub-https/data", "aihub-https/config", "deploy-probe"} {
		if st, err := os.Stat(filepath.Join(d.w, "srv", "compose", dir)); err != nil || !st.IsDir() {
			t.Errorf("%s is not a dir beside the compose file: %v", dir, err)
		}
	}
	dl := d.logOf("log-docker")
	for _, want := range []string{
		"local docker pull " + httpsCaddyRef,
		"server docker load",
		"server docker tag sha256:caddyid polyforge/aihub-https:caddy-2.10.2-alpine",
		"up -d --no-deps --force-recreate aihub-https",
	} {
		if !strings.Contains(dl, want) {
			t.Errorf("docker log lacks %q\n%s", want, dl)
		}
	}
	if strings.Contains(dl, "server docker pull") {
		t.Errorf("the server never pulls (the Caddy image is shipped like the AIHub's):\n%s", dl)
	}
	if iUp, iFront := strings.Index(dl, " up -d --no-deps aihub"), strings.Index(dl, "--force-recreate aihub-https"); iUp < 0 || iFront < iUp {
		t.Errorf("the front starts after the AIHub is up:\n%s", dl)
	}
	for _, want := range []string{"HTTPS front: https://" + httpsDomain + "/ answers", "deployed=v2.3.0 previous=v2.2.1"} {
		if !strings.Contains(out, want) {
			t.Errorf("deploy output lacks %q\n%s", want, out)
		}
	}
}

func TestDeployHTTPSPreflightRefuses(t *testing.T) {
	for _, c := range []struct{ name, probe, busy, want string }{
		{"the domain does not resolve", "noresolve", "", httpsDomain + " does not resolve"},
		{"port 80 is closed", "refused80", "", "http://" + httpsDomain + "/.well-known/polyforge-deploy-probe/"},
		{"port 443 is closed", "refused443", "", "http://" + httpsDomain + ":443/.well-known/polyforge-deploy-probe/"},
		{"another machine answers", "other", "", "resolves to another machine (it answered from 198.51.100.77, HTTP 200)"},
		{"80 is taken on the server", "ok", "80", "port 80 on the server is in use by another program"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var extra []string
			if c.busy != "" {
				extra = append(extra, "FAKE_PORT_BUSY="+c.busy)
			}
			for _, args := range [][]string{{"v2.3.0", "--dry-run"}, {"v2.3.0", "--confirm", "v2.3.0"}} {
				d := httpsWorld(t, c.probe, extra...)
				out, err := d.run("", args...)
				if exitCode(err) != 1 || !strings.Contains(out, "REFUSED (HTTPS preflight)") || !strings.Contains(out, c.want) {
					t.Fatalf("%v: want exit 1 + an HTTPS preflight refusal naming %q, got %v\n%s", args, c.want, err, out)
				}
				d.assertNothingMutated("v2.2.1")
				if strings.Contains(d.composeText(), "aihub-https") {
					t.Fatalf("the compose file changed:\n%s", d.composeText())
				}
			}
		})
	}
}

func TestDeployHTTPSRunningFrontAndThePlainPort(t *testing.T) {
	// a front already serving the domain: the probe goes through it over HTTPS
	front := func(t *testing.T, probe string, extra ...string) *deployWorld {
		d := httpsWorld(t, probe, extra...)
		wf(t, filepath.Join(d.w, "dk-server", "https-running"), "", 0o644)
		wf(t, filepath.Join(d.w, "srv", "compose", "Caddyfile"), "# Written by .polyforge/deploy.sh from AIHUB_DOMAIN; a deploy rewrites it.\n"+httpsDomain+" {\n\treverse_proxy aihub:8080\n}\n", 0o644)
		return d
	}
	t.Run("local closes the plain port to the outside once HTTPS answers", func(t *testing.T) {
		d := front(t, "ok", "AIHUB_PLAIN_PORT=local")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy: %v\n%s", err, out)
		}
		if !strings.Contains(out, "HTTPS preflight: https://"+httpsDomain+"/ answers through the running front") {
			t.Errorf("output lacks the running front's probe\n%s", out)
		}
		cf := d.composeText()
		if !strings.Contains(cf, `    ports: ["127.0.0.1:8080:8080"]`) || strings.Contains(cf, "\"8080:8080\"") {
			t.Fatalf("the plain port is not local-only:\n%s", cf)
		}
		// back to open restores the published port
		d2env := append([]string{}, d.env...)
		d.env = append(d2env, "AIHUB_PLAIN_PORT=open")
		d.release("v2.3.1", true, digNew, digNew)
		if out, err := d.run("", "v2.3.1", "--confirm", "v2.3.1"); err != nil {
			t.Fatalf("deploy back to open: %v\n%s", err, out)
		}
		if cf := d.composeText(); !strings.Contains(cf, `    ports: ["8080:8080"]`) {
			t.Fatalf("open did not publish 8080 again:\n%s", cf)
		}
	})
	t.Run("an invalid certificate refuses", func(t *testing.T) {
		d := front(t, "tls")
		out, err := d.run("", "v2.3.0", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "the certificate is not valid") {
			t.Fatalf("want exit 1 + the certificate refusal, got %v\n%s", err, out)
		}
	})
	t.Run("local before any front answers refuses", func(t *testing.T) {
		d := httpsWorld(t, "ok", "AIHUB_PLAIN_PORT=local")
		out, err := d.run("", "v2.3.0", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "AIHUB_PLAIN_PORT=local closes the plain :8080") {
			t.Fatalf("want exit 1 + the local-first refusal, got %v\n%s", err, out)
		}
	})
	t.Run("a front serving another domain refuses", func(t *testing.T) {
		d := front(t, "ok")
		wf(t, filepath.Join(d.w, "srv", "compose", "Caddyfile"), "old.example.com {\n\treverse_proxy aihub:8080\n}\n", 0o644)
		out, err := d.run("", "v2.3.0", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "aihub-https is running for old.example.com") {
			t.Fatalf("want exit 1 + the domain-change refusal, got %v\n%s", err, out)
		}
	})
}

func TestDeployHTTPSConfigChecks(t *testing.T) {
	for _, c := range []struct{ env, want string }{
		{"AIHUB_DOMAIN=https://aihub.example.com", "AIHUB_DOMAIN must be a lower-case host name"},
		{"AIHUB_DOMAIN=aihub.example.com:443", "AIHUB_DOMAIN must be a lower-case host name"},
		{"AIHUB_PLAIN_PORT=closed", "AIHUB_PLAIN_PORT must be open or local"},
	} {
		d := httpsWorld(t, "ok", c.env)
		out, err := d.run("", "v2.3.0", "--dry-run")
		if exitCode(err) != 2 || !strings.Contains(out, c.want) {
			t.Fatalf("%s: want exit 2 + %q, got %v\n%s", c.env, c.want, err, out)
		}
	}
}

func TestDeployWithoutDomainLeavesTheDeployAsItWas(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	d.env = append(d.env, "AIHUB_PLAIN_PORT=local") // read only with a domain
	for _, args := range [][]string{{"v2.3.0", "--dry-run"}, {"v2.3.0", "--confirm", "v2.3.0"}} {
		out, err := d.run("", args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		for _, no := range []string{"HTTPS preflight", "HTTPS front", "aihub-https", "AIHUB_DOMAIN", "Caddy", "plain :8080"} {
			if strings.Contains(out, no) {
				t.Errorf("%v: output mentions %q without a domain\n%s", args, no, out)
			}
		}
	}
	want := "services:\n  aihub:\n    image: polyforge/aihub:v2.3.0\n    stop_grace_period: 15s\n    ports:\n      - \"8080:8080\"\n" +
		"    healthcheck:\n      # any HTTP answer proves the server is up (no unauthenticated health route)\n" +
		"      test: [\"CMD\", \"curl\", \"-s\", \"-o\", \"/dev/null\", \"http://127.0.0.1:8080/\"]\n      interval: 30s\n      timeout: 3s\n      retries: 3\n" +
		"  other:\n    image: busybox\n"
	if got := d.composeText(); got != want {
		t.Fatalf("compose file without a domain:\n%s\nwant\n%s", got, want)
	}
	if strings.Contains(d.logOf("log-docker"), "caddy") || strings.Contains(d.logOf("log-ssh"), "deploy-probe") {
		t.Fatalf("no Caddy and no probe without a domain:\n%s\n%s", d.logOf("log-docker"), d.logOf("log-ssh"))
	}
}
