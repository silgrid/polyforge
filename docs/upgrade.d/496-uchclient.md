
## v0.3.0, Mac 应用可选更新频道 (polyforge#496, rc.4)

Mac 应用在 设置 › 界面 › 使用偏好 →「Mac 应用」节新增「更新频道」：正式版、预览版（默认）、开发版（与主机相同，只在当前显示的主机有开发版资格时列出和生效，否则按预览版），分别对应 `https://dl.polyforge.silgrid.ai/channels/release|rc|dev/`，三个频道用同一把公开钥匙（key id `dev-1a312310322d2bf5`）。应用更新、「新建 Docker 主机」的安装包、主机镜像和共享 AIHub 升级都从所选频道读取。版本按发布顺序比较（`X.dev.N` 在 `X` 之前，`0.3.0-rc.3.1` 在 rc.3 与 rc.4 之间）。切换频道只往前走：所选频道的最新版比当前的新才提供更新，从不降级。旧应用读的是 `/channels/dev`，升级到 rc.4 应用后默认改读 `/channels/rc`；选择保存在应用数据目录的 `update-channel.json`，无需迁移。应用更新的安装命令按频道取主页上的 `install-mac.sh`（预览版）或 `install-mac-release.sh`、`install-mac-dev.sh`。主机自己的频道在主机设置里单独选择。
