#!/usr/bin/env bash
# tools/gate/run.sh: run the local gate in this checkout. When the host can
# create mount and network namespaces, gate.sh runs directly; otherwise a
# temporary container starts from the current container's image and mounts.
# Arguments and the exit code pass through unchanged. A run that ended with
# flaky tests (gate.sh names its flaky.tsv in its output) then files a ticket
# for each; inside a workflow step the lane does that.
set -uo pipefail

GATE=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)
REPO=$(cd -- "$GATE/../.." && pwd -P)
cd "$REPO" || exit 2
log=$(mktemp) || exit 1
trap 'rm -f "$log"' EXIT

# run_gate CMD...: runs the gate as CMD, files the flaky tests and exits with
# its code. CMD is a background job so that a signal here reaches it at once;
# env undoes the ignored SIGINT and SIGQUIT such a job starts with.
run_gate() {
  local rc gate output list
  exec 3> >(exec tee -i "$log")
  output=$!
  env --default-signal=INT,QUIT "$@" >&3 3>&- &
  gate=$!
  exec 3>&-
  trap 'trap "" INT TERM; kill -INT "$gate"; wait "$gate"; exit $?' INT
  trap 'trap "" INT TERM; kill -TERM "$gate"; wait "$gate"; exit $?' TERM
  wait "$gate"
  rc=$?
  wait "$output"
  list=$(sed -n 's/^偶发 [0-9]* 条：//p' "$log")
  if [[ -n $list && -z ${PF_WI_ID:-} ]]; then
    node "$GATE/lib/flaky-tickets.mjs" "$list" || echo "run.sh: the flaky tests of $list have no ticket" >&2
  fi
  exit "$rc"
}

if command -v unshare >/dev/null 2>&1 && unshare -n -m true >/dev/null 2>&1; then
  run_gate bash "$GATE/gate.sh" "$@"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "run.sh: neither unshare -n -m nor docker is available; cannot isolate the gate" >&2
  exit 1
fi

self=$(hostname)
if ! inspect=$(docker inspect "$self" 2>/dev/null); then
  echo "run.sh: docker inspect cannot read the current container ($self): no namespaces and no inspectable container" >&2
  exit 1
fi
parsed=$(mktemp) || exit 1
if ! printf '%s' "$inspect" | node -e '
let s = "";
process.stdin.on("data", (c) => { s += c; }).on("end", () => {
  let c;
  try { c = JSON.parse(s)[0]; } catch { process.exit(2); }
  const image = (c && c.Config && c.Config.Image) || (c && c.Image);
  if (!image) process.exit(3);
  const out = [image];
  for (const m of c.Mounts || []) {
    out.push(m.Type || "", m.Name || "", m.Source || "", m.Destination || "", m.RW === false ? "ro" : "rw");
  }
  process.stdout.write(out.join("\0") + "\0");
});
' > "$parsed"; then
  rm -f "$parsed"
  echo "run.sh: docker inspect of $self gave no image or mounts" >&2
  exit 1
fi
mapfile -d '' -t fields < "$parsed"
rm -f "$parsed"
if (( ${#fields[@]} < 1 || ${#fields[@]} % 5 != 1 )); then
  echo "run.sh: docker inspect of $self gave no image or mounts" >&2
  exit 1
fi
image=${fields[0]}
mounts=()
for ((i = 1; i < ${#fields[@]}; i += 5)); do
  type=${fields[i]} name=${fields[i + 1]} source=${fields[i + 2]} dest=${fields[i + 3]} mode=${fields[i + 4]}
  case $type in
    tmpfs) mounts+=(--tmpfs "$dest") ;;
    volume) mounts+=(-v "${name:-$source}:$dest:$mode") ;;
    *) mounts+=(-v "$source:$dest:$mode") ;;
  esac
done

home=${HOME:?HOME is not set}
path="$home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
prep='set -e; for t in node npm npx; do ln -sf /usr/local/bin/$t /usr/bin/$t; done; rm -rf /opt/polyforge /usr/local/bin/pf; rm -f /usr/lib/locale/locale-archive; set +e'
envs=(-e "HOME=$home" -e "PATH=$path" -e LANG=C.UTF-8 -e TZ=UTC)
if [[ -n ${PF_RELEASE_CONFIG:-} ]]; then
  envs+=(-e "PF_RELEASE_CONFIG=$PF_RELEASE_CONFIG")
fi

run_gate docker run --rm --init \
  --cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt apparmor=unconfined \
  --shm-size 1g \
  "${mounts[@]}" \
  --tmpfs "$home/.local/share/pf-antigravity" \
  "${envs[@]}" \
  --workdir "$REPO" --entrypoint bash "$image" \
  -c "$prep"'; umask 022; exec bash tools/gate/gate.sh "$@"' gate "$@"
