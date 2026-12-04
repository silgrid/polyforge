# 删公钥：按注释标记删掉本任务那一行；cat > 原文件保留 inode、属主与权限。输入：环境变量 TAG = "pf-migx:<job>:"
f="$HOME/.ssh/authorized_keys"; [ -f "$f" ] || exit 0
t="$f.pf-migx.$$"
grep -vF " $TAG" "$f" > "$t"; rc=$?
[ $rc -le 1 ] || { rm -f "$t"; exit 20; }
cat "$t" > "$f"; rm -f "$t"
