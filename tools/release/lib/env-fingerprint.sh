#!/usr/bin/env bash
# Reuse requires the same user, umask, HOME, container engine and declared tool paths.
set -uo pipefail

die() { printf 'env-fingerprint: %s\n' "$*" >&2; exit 2; }

setting=''
if [[ ${1:-} == --setting ]]; then
  setting=${2:-}
  [[ $setting == umask ]] || die "unknown setting '${setting}' (known: umask)"
  shift 2
fi
(( $# == 1 )) || die 'usage: env-fingerprint [--setting umask] ROOT'
root=$1
conf=$root/.polyforge/verify-scope.conf

declared_umask=''
tools=()
if [[ -f $conf ]]; then
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line#"${line%%[![:space:]]*}"}
    case $line in
      env_umask=*)
        v=${line#env_umask=}
        v=${v%"${v##*[![:space:]]}"}
        [[ $v =~ ^0?[0-7]{3}$ ]] || die "conf rejects env_umask '${v}' (expected an octal umask such as 022): ${line}"
        [[ -z $declared_umask ]] || die "conf declares env_umask twice: ${line}"
        declared_umask=$v ;;
      env_tool=*)
        v=${line#env_tool=}
        read -r -a names <<< "$v"
        (( ${#names[@]} )) || die "conf rejects an empty env_tool: ${line}"
        for n in "${names[@]}"; do
          [[ $n =~ ^[A-Za-z0-9._+-]+$ ]] || die "conf rejects env_tool name '${n}' (letters, digits, '.', '_', '+', '-'): ${line}"
          tools+=("$n")
        done ;;
    esac
  done < "$conf"
elif [[ -e $conf ]]; then
  die "$conf is not a readable file"
fi

if [[ -n $setting ]]; then
  [[ -z $declared_umask ]] || printf '%s\n' "$declared_umask"
  exit 0
fi

resolved() {   # resolved NAME: NAME's real path on PATH, or "-"
  local p
  p=$(command -v -- "$1" 2> /dev/null) || { echo -; return; }
  [[ $p == /* ]] || { echo -; return; }
  readlink -f -- "$p" 2> /dev/null || echo "$p"
}

engine='-'
for cli in docker podman; do
  p=$(resolved "$cli")
  [[ $p != - ]] || continue
  ver='-'
  if command -v timeout > /dev/null 2>&1; then
    ver=$(timeout 5 "$cli" version --format '{{.Server.Version}}' 2> /dev/null | head -n 1)
    [[ -n $ver ]] || ver='-'
  fi
  engine="$cli $p $ver"
  break
done

printf 'env.umask\t%s\n' "$(umask)"
printf 'env.user\t%s:%s %s\n' "$(id -u 2> /dev/null || echo -)" "$(id -g 2> /dev/null || echo -)" "$(id -un 2> /dev/null || echo -)"
printf 'env.home\t%s\n' "${HOME:--}"
printf 'env.engine\t%s\n' "$engine"
for n in "${tools[@]}"; do
  printf 'env.tool.%s\t%s\n' "$n" "$(resolved "$n")"
done
