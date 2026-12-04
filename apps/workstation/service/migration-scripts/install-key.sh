# 装公钥（在源机器上以登录用户执行；由 Mac 客户端 ssh2 / B 的一次性密码登录 / 用户手动执行）。
# 输入：环境变量 PUB = "ssh-ed25519 AAAA… pf-migx:<job>:<host>"。过期时间在源机器本地算（兼容 OpenSSH 7.7+ 的本地时区格式）。
umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || exit 10
exp=$(date -d '+24 hours' +%Y%m%d%H%M 2>/dev/null || date -v+24H +%Y%m%d%H%M) || exit 11
printf 'restrict,expiry-time="%s" %s\n' "$exp" "$PUB" >> "$HOME/.ssh/authorized_keys" || exit 12
chmod 600 "$HOME/.ssh/authorized_keys"
