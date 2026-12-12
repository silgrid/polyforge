## v0.3.0, Darwin arm64 原生主机打包（polyforge#551, rc.5）

现有主机无需操作：这是构建和校验入口，Linux 包不变，不会把 Mac 的 Kiri 主机切换为原生主机。要生成真实 Darwin 包，构建者还需准备真实的 arm64 PTY 助手和官方 Node 归档，并核对、录入其上游 SHA-256；Mac 上的运行与升级另验。
