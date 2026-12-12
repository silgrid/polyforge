#!/bin/sh
# Chromium's sandbox needs unprivileged user namespaces; where AppArmor restricts them, only a profile for this
# program allows them (polyforge-client.apparmor beside this script), and installing it takes root once.
dir=$(dirname "$(readlink -f "$0")")
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && [ ! -e /etc/apparmor.d/polyforge-client ]; then
  command="sudo install -m 644 '$dir/polyforge-client.apparmor' /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r /etc/apparmor.d/polyforge-client"
  message="此系统限制了用户命名空间，Polyforge 需要一份 AppArmor 配置才能启动。请在终端执行下面的命令，然后重新打开 Polyforge：

$command"
  printf '%s\n' "$message" >&2
  if command -v zenity >/dev/null 2>&1; then
    zenity --info --no-markup --title=Polyforge --text="$message" 2>/dev/null
  elif command -v notify-send >/dev/null 2>&1; then
    notify-send Polyforge "$message" 2>/dev/null
  fi
  exit 1
fi
exec "$dir/polyforge-client" "$@"
