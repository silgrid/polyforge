# shellcheck shell=bash
# lib/config.sh: this machine's release settings, from one file outside every repository, so that no credential, key path or host
# name enters the code. File: $PF_RELEASE_CONFIG, default ${XDG_CONFIG_HOME:-~/.config}/polyforge-release/release.env; template:
# config/release.env.example. KEY=value lines, # comments and blank lines; a value is literal (one pair of surrounding quotes is
# dropped; no $, `, <, >, newline), a leading ~/ is $HOME/. Unknown or repeated keys, a missing required key, an invalid value or a
# group/world-writable file stop with every problem listed. The values land in variables of the same names.

RELEASE_CONFIG_REQUIRED=(PF_RELEASE_SIGNING_KEY PF_RELEASE_PUBLIC_KEY
  PF_RELEASE_DATA_DIR PF_RELEASE_MIRROR PF_RELEASE_STATE_DIR PF_RELEASE_SCRATCH
  PF_RELEASE_DL_ORIGIN PF_RELEASE_SITE_ORIGIN PF_RELEASE_VM_HOST PF_RELEASE_VM_PUB_USER PF_RELEASE_VM_PUB_KEY)
# Only vm/provision.sh needs these; it checks them itself.
RELEASE_CONFIG_OPTIONAL=(PF_RELEASE_VM_ROOT_KEY PF_RELEASE_VM_HOSTKEY PF_RELEASE_VM_SSH_ALLOW_FROM)
# Accepted and skipped, so that a config file still naming them loads. Transition: drop PF_RELEASE_LEGACY_ORIGIN once the old
# download server's rollback window closes, PF_RELEASE_ANDROID_ENV (tools/android-env.sh replaces it) once v0.3.0 is released.
RELEASE_CONFIG_IGNORED=(PF_RELEASE_LEGACY_ORIGIN PF_RELEASE_ANDROID_ENV)

release_config_file() { printf '%s\n' "${PF_RELEASE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/polyforge-release/release.env}"; }

release_config_check() {
  local key=$1 value=$2
  case $key in
    *_ORIGIN) [[ $value =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || echo "$key 要是 http(s)://主机[:端口]（不带路径和结尾斜杠）：'$value'" ;;
    PF_RELEASE_VM_HOST) [[ $value =~ ^[A-Za-z0-9.:-]+$ ]] || echo "$key 要是主机名或 IP：'$value'" ;;
    PF_RELEASE_VM_PUB_USER) [[ $value =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || echo "$key 要是 Linux 用户名：'$value'" ;;
    PF_RELEASE_VM_HOSTKEY) [[ $value =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || echo "$key 要是 ssh-keygen -l 的 SHA256:… 指纹：'$value'" ;;
    PF_RELEASE_VM_SSH_ALLOW_FROM) [[ $value =~ ^[0-9A-Fa-f.:/,]+$ ]] || echo "$key 要是 IP 或 CIDR（逗号分隔）：'$value'" ;;
    *) [[ $value == /* && $value != *//* ]] || echo "$key 要是绝对路径：'$value'" ;;
  esac
}

# The file is the one source: PF_RELEASE_* already set in the environment are overwritten.
release_config_load() {
  local file line key value n=0 problem known=" ${RELEASE_CONFIG_REQUIRED[*]} ${RELEASE_CONFIG_OPTIONAL[*]} ${RELEASE_CONFIG_IGNORED[*]} "
  local -a problems=()
  local -A seen=()
  file=$(release_config_file)
  if [[ ! -f $file ]]; then
    printf '错误：没有发布配置 %s（凭据与本机环境不写在 kit 里，lib/config.sh）。\n' "$file" >&2
    printf '  install -D -m 600 %s %s\n  然后把每个 <…> 换成本机的值；或用 PF_RELEASE_CONFIG 指向别的文件。\n' \
      "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)/config/release.env.example" "$file" >&2
    return 1
  fi
  [[ -z $(find "$file" -maxdepth 0 -perm /022) ]] || problems+=("$file 组或其他用户可写（它决定用哪把私钥签名、发到哪台机器）：chmod 600")
  for key in "${RELEASE_CONFIG_REQUIRED[@]}" "${RELEASE_CONFIG_OPTIONAL[@]}" "${RELEASE_CONFIG_IGNORED[@]}"; do unset "$key"; done
  while IFS= read -r line || [[ -n $line ]]; do
    n=$((n + 1))
    [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ ! $line =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]]; then problems+=("第 $n 行不是 KEY=value"); continue; fi
    key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
    [[ $known == *" $key "* ]] || { problems+=("第 $n 行：未知的键 $key"); continue; }
    [[ -z ${seen[$key]:-} ]] || { problems+=("第 $n 行：$key 重复（第 ${seen[$key]} 行已给出）"); continue; }
    seen[$key]=$n
    [[ " ${RELEASE_CONFIG_IGNORED[*]} " != *" $key "* ]] || continue
    if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
    if [[ $value == *[\$\`\<\>]* ]]; then problems+=("第 $n 行：$key 还是模板占位符或含 \$ \` < >：'$value'"); continue; fi
    [[ ${value:0:1} == '~' && ${value:1:1} == / ]] && value=$HOME/${value:2}
    problem=$(release_config_check "$key" "$value")
    [[ -z $problem ]] || { problems+=("第 $n 行：$problem"); continue; }
    printf -v "$key" '%s' "$value"
  done < "$file"
  for key in "${RELEASE_CONFIG_REQUIRED[@]}"; do
    [[ -n ${seen[$key]:-} ]] || problems+=("缺 $key")
  done
  if (( ${#problems[@]} )); then
    printf '错误：发布配置 %s 有问题：\n' "$file" >&2
    printf '  - %s\n' "${problems[@]}" >&2
    printf '  模板（只有占位符）：%s/config/release.env.example\n' "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)" >&2
    return 1
  fi
}
