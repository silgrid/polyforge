# 从 {{PREV}} 升级到 {{NEXT}}（Mac 包，迁移版）

{{NEXT}} 是自建分发频道的迁移版：应用、主机镜像和以后的在线更新都改从 `https://dl.polyforge.silgrid.ai` 获取，并用 dev 公钥验签。适用于现在装着 {{PREV}}（或之前在线更新到 {{VIA}}）的 Mac。

**不需要备份数据卷。** {{NEXT}} 沿用同一对 Kiri 卷：第一次启动时，新镜像把卷上现有的版本登记下来，再把自带的 {{NEXT}} 切上去；切换失败会自动回到原来的版本。会话、凭据、工作空间和内置 AIHub 的数据都保留。保险起见，建议先用「导出数据」留一份（设置 → 主机 → 「导出数据」）。

## 这一版需要知道的

- **所有页面要重新登录一次**：登录会话改为新格式（session v2），升级后浏览器、手机和应用里打开的主机页都要再输一次主机密钥；如果之后回退到 {{PREV}}，还会再要求登录一次。
- **内置 AIHub 默认开启**：新版本首次启动会自动启动内置 AIHub（可在 设置 → Polyforge → AIHub 停止）。
- **「新建 Docker 主机」**：要等频道上发布了安装包信封才会出现（本版本随发布一起上线）；在那之前该入口隐藏。
- **检查更新**：菜单「检查更新…」读取频道上签名的 Mac 版本信息，有新版本时给出一行安装命令。

## 安装 {{NEXT}}

```sh
curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh
```

脚本会先退出 Polyforge（本机停下最多约 90 秒，启动页显示「正在停止主机…」），校验签名和 sha256，替换应用并重新打开。也可以手动解压 `{{ZIP}}` 替换 `Polyforge.app`。

装好后，设置 → 主机里的主机版本应为 `{{NEXT}}`。第一次启动会载入新的主机镜像（约 1 分钟），之后再打开不会重复载入。新版本起不来时，应用自动回到上一个主机镜像，并提示「新版本无法启动，已回到上一版本」。

## 需要回到 {{PREV}} 时

1. 退出 Polyforge。
2. 在终端里把本机的 Bundle 退回上一版本（用新镜像离线执行，不联网）：

   ```sh
   img=$(docker --context kiri image ls --no-trunc -q --filter label=ai.silgrid.polyforge.base=1 | head -n 1)
   run() { docker --context kiri run --rm --network none --init --pull never \
     --mount type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station \
     --entrypoint /opt/polyforge/bootstrap/enter-station.sh "$img" /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/bundle.mjs "$@"; }
   run status      # selection.current.id 与 selection.previous.id
   run revert --expect-current <current.id> --to <previous.id>
   ```

   输出 `"status":"reverted"` 即完成。
3. 装回 {{PREV}} 包并打开；它能直接在同一对卷上启动。

回退到旧包后内置 AIHub 不运行，数据保留在本机数据卷；再次升级后自动恢复。回退后页面会再要求登录一次。
