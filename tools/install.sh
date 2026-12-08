#!/bin/sh
# Stand-in for the v0.2 installer. v0.2 machines and Pi Web still fetch
# tools/install.sh from main; main now carries v0.3, which has no host
# installer, so this file fetches the v0.2 installer from release/v0.2 and
# runs it with the same arguments, environment and stdin (Pi Web passes the
# key as `-` on stdin). It adds no install logic of its own.
#
# Every line sits in main, called on the last line: under `curl | bash` a
# truncated download runs nothing, and bash has read the whole script
# before the installer starts, so the installer's stdin is what follows
# (nothing, or the key a caller wrote).
main() {
  url=https://raw.githubusercontent.com/silgrid/polyforge/refs/heads/release/v0.2/tools/install.sh
  echo "polyforge: v0.2 安装脚本已移到 release/v0.2（main 现在是 v0.3），下面执行那里的 tools/install.sh" >&2
  dir=$(mktemp -d) || { echo "ERROR: cannot create a temp directory; nothing on this machine was changed." >&2; exit 1; }
  if ! curl -fsSL -o "$dir/install.sh" "$url" </dev/null || [ ! -s "$dir/install.sh" ]; then
    rm -rf "$dir"
    echo "ERROR: cannot download $url; nothing on this machine was changed." >&2
    exit 1
  fi
  rc=0
  bash "$dir/install.sh" "$@" || rc=$?
  rm -rf "$dir"
  exit "$rc"
}
main "$@"
