// /etc/ld.so.preload: the host release's own node (…/releases/<v>/runtime/bin/node) loads /rig/fake/node-darwin.cjs first,
// however it is started (the app, hostop and bin/pf all start it with a clean environment). It also trusts
// the rig's channel. hostop also writes V8 coverage.
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <unistd.h>
__attribute__((constructor)) static void rig(int argc, char **argv) {
  char exe[4096]; ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (n < 0) return; exe[n] = 0;
  if (!strstr(exe, "/.local/lib/polyforge/") || !strstr(exe, "/runtime/bin/node")) return;
  setenv("NODE_OPTIONS", "--require=/rig/fake/node-darwin.cjs", 1);
  setenv("NODE_EXTRA_CA_CERTS", "/work/tls.crt", 1);
  for (int i = 1; i < argc; i++) if (strstr(argv[i], "/hostop/hostop.mjs")) setenv("NODE_V8_COVERAGE", "/run/rig/cov", 1);
}
