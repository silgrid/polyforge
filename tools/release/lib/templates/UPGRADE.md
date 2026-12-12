# 从 {{PREV}} 升级到 {{NEXT}}（Mac 应用）

适用于现在装着 {{PREV}} 的 Mac。这次只替换应用本身：本机主机的版本、会话、工作空间和内置 AIHub 的数据都不动。

## 安装 {{NEXT}}

推荐一行命令（会先退出 Polyforge，替换应用后重新打开）：

```sh
curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh
```

或者手动：退出 Polyforge（⌘Q），解压 `{{ZIP}}`，用其中的 `Polyforge.app` 替换旧的，再打开。

本机主机的版本不随应用升级；频道里有更新的主机版本时，菜单栏会出现「更新本机主机到 …」。

## 需要回到 {{PREV}} 时

1. 退出 Polyforge（⌘Q）。
2. 装回 {{PREV}} 的应用包并打开。

本机主机不受影响。若还要把本机主机退回它的上一版本，在主机空闲时用菜单栏的「回到上一版本 …」。
