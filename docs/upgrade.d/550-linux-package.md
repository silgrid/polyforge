## v0.3.0, Linux 桌面客户端用户安装 (polyforge#550, rc.5)

Linux amd64 桌面客户端改用 `tar.gz`。普通账户把归档解到 `~/.local/lib/polyforge-client/`，将版本目录里的 `.desktop` 和图标复制到用户的应用菜单和图标目录，详见 [Linux 桌面客户端](../apps/desktop/README.md#linux-amd64-桌面客户端)。以后换版时解开新版并替换菜单入口，不需要管理员权限；本次不提供自动更新。已有客户端的用户配置不迁移也不删除；关闭旧客户端后再启动新版。本机不使用 Linux 客户端的用户无需操作。
