## v0.3.0, 内置 AIHub 异常停机检查 (polyforge#548, rc.5)

无需额外操作。Linux 原生主机的安装流程会为内置 AIHub 启用启动检查，不需要手工改服务或迁移数据库。上次未正常退出时，AIHub 会在接收请求前检查数据库；如果日志报 `aihub-integrity-failed`，服务不会启动，请通过主机管理从可用快照恢复，不要手工删除 `running.json` 来跳过检查。若检查达到十分钟上限，服务会记录 `aihub-check-timeout` 并继续启动。共享 AIHub 和 Mac 的 Kiri 主机不受影响。
