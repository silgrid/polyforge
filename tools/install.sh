#!/bin/sh
# Stand-in for the v0.2 installer: v0.2 machines still fetch tools/install.sh from main, so this runs release/v0.2's with the same
# arguments, environment and stdin (a key may be passed as `-` on stdin).
# Every line sits in main, called on the last line: under `curl | bash` a truncated download runs nothing, and bash has read the
# whole script before the installer starts, so the installer's stdin is only what follows.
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
