## v0.3.0, 主页的主频道取第一个有 Mac 版的频道 (polyforge#496, rc.4)

- 主页的主区（首屏按钮、`install-mac.sh`）按预览版 rc、正式版 release、开发版 dev 的顺序，取第一个已有 Mac 版的频道；预览版还没有 Mac 版时，主页以开发版为主区，预览版一栏显示尚未发布。
- Mac 应用的「检查更新」安装命令一律用所选频道自己的脚本 `install-mac-<频道>.sh`，不再用 `install-mac.sh`。
