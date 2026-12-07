# shellcheck shell=bash
# lib/env-settings.sh: the environment settings the repository declares for every run of its checks
# (.polyforge/verify-scope.conf env_umask=, read by workflows/_shared/scripts/env-fingerprint, the one definition the
# develop lane's verification and the gates share), applied to this shell. Sourced first by dev-release.sh and
# precheck.sh, before anything else is written. No declaration, or one the script refuses, stops the kit: a release
# never runs under an umask its gate records were not made under.
_env_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
_env_umask=$(bash "$_env_root/workflows/_shared/scripts/env-fingerprint" --setting umask "$_env_root") ||
  { echo "env-settings.sh：读不了 $_env_root/.polyforge/verify-scope.conf 的环境设定" >&2; exit 2; }
[[ -n $_env_umask ]] || { echo "env-settings.sh：$_env_root/.polyforge/verify-scope.conf 没有声明 env_umask" >&2; exit 2; }
umask "$_env_umask"
unset _env_root _env_umask
