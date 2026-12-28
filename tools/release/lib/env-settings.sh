# shellcheck shell=bash
# Applies the umask .polyforge/verify-scope.conf declares (env_umask=) to this shell, before anything is written. No valid
# declaration stops the kit: a release never runs under an umask its gate records were not made under.
_env_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
_env_umask=$(bash "$_env_root/tools/release/lib/env-fingerprint.sh" --setting umask "$_env_root") ||
  { echo "env-settings.sh：读不了 $_env_root/.polyforge/verify-scope.conf 的环境设定" >&2; exit 2; }
[[ -n $_env_umask ]] || { echo "env-settings.sh：$_env_root/.polyforge/verify-scope.conf 没有声明 env_umask" >&2; exit 2; }
umask "$_env_umask"
unset _env_root _env_umask
