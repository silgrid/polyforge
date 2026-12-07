# 从 {{PREV}} 升级到 {{NEXT}}（Mac 包）

适用于现在装着 {{PREV}} 包的 Mac。

**不需要备份数据卷。** {{NEXT}} 沿用同一对 Kiri 卷，首次启动时只是把本机切到新版本，会话、凭据、工作空间和内置 AIHub 的数据都保留。
保险起见，建议升级前先用应用自带的「导出数据」留一份。

## 1. 导出数据（建议）

{{PREV}} 应用开着时：设置 → 主机 → 「导出数据」，选一个文件夹（建议选外接盘或 `~/polyforge-backup/`）。

- 导出期间本机会暂停，完成后自动恢复。
- 生成的 `polyforge-backup-<时间>.tar.gz` 含登录凭据和密钥，请妥善保管，不要放进会自动同步的目录。

## 2. 安装 {{NEXT}}

推荐一行命令（会先退出 Polyforge，本机停下最多约 90 秒，然后替换应用并重新打开；运行方式是「后台持续运行」时本机不停，新版本打开后接管它）：

```sh
curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh
```

或者手动：退出 Polyforge（⌘Q；窗口里会显示停止本机的进度，等应用完全退出；后台持续运行时 ⌘Q 不停本机，新版本打开后接管），解压 `{{ZIP}}`，用其中的 `Polyforge.app` 替换旧的，再打开。

装好后，设置 → 主机里的主机版本应为 `{{NEXT}}`。第一次启动会载入新的主机镜像并切换本机版本，稍等片刻；之后再打开不会重复载入。
新版本起不来时，应用会自动回到上一个主机镜像，并提示「新版本无法启动，已回到上一版本」，数据不受影响。

## 需要回到 {{PREV}} 时

1. 退出 Polyforge，并让本机停下（运行方式是「后台持续运行」时用菜单栏的「停止本机并退出」，⌘Q 不会停本机）。
2. 在终端里把本机的 Bundle 退回上一版本（用新镜像离线执行，不联网；`status` 先看当前和上一版本的 id）：

   ```sh
   img=$(docker --context kiri image ls --no-trunc -q --filter label=ai.silgrid.polyforge.base=1 | head -n 1)
   run() { docker --context kiri run --rm --network none --init --pull never \
     --mount type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station \
     --entrypoint /opt/polyforge/bootstrap/enter-station.sh "$img" /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/bundle.mjs "$@"; }
   run status      # selection.current.id 与 selection.previous.id
   run revert --expect-current <current.id> --to <previous.id>
   ```

   输出 `"status":"reverted"` 即完成；内置 AIHub 用旧版本自己的快照恢复。
3. 装回 {{PREV}} 包并打开。

回退到旧包后内置 AIHub 不运行（旧包不支持），数据保留在本机数据卷；再次升级后自动恢复。
