# 自建分发频道工具

`dl.polyforge.silgrid.ai` 频道的开发机侧工具（分发方案 v2 §4、§5）。从 `apps/` 目录使用 Node 24，不需要 npm 依赖。

## envelope.mjs：签名信封

频道上的每个清单（`manifest-<v>.json`、上线指针 `manifest.json`、`index.json`）都是一个单文件信封：

```json
{"key":"dev-3f9a1c0e5b7d2a64","payload":"<base64(payload 原始字节)>","signature":"<base64(64 字节 Ed25519)>"}
```

- `key`：`<名字>-<公钥 SPKI DER 的 SHA-256 前 16 位十六进制>`。名字是密钥名：`release`、`rc`、`dev` 三个公开频道共用一把钥匙，名字固定为 `dev`；发布工具的演练频道 `test` 用一次性钥匙，名字是 `test`。信封不校验 `channel` 的取值，读者按自己期待的频道核对（`--channel`）。
- `signature`：对 payload **原始字节**的 Ed25519 签名。读者先验签，再解析 payload，不做 JSON 规范化。
- payload 必须是 JSON 对象，带 `schema`（正整数）、`kind`、`channel`、`version`（`X.Y.Z` 加可选预发布段，无前导零、无构建元数据）、`published`（`2026-12-20T03:00:00Z` 形式的 UTC 秒）。
- 信封不超过 64 KiB。

```sh
# 密钥 id
node workstation/channel/envelope.mjs key-id --name dev --public-key /path/public.pem
# 签名：一个进程签全部信封；私钥只从标准输入读（不进 argv、环境变量或文件路径参数）
node workstation/channel/envelope.mjs sign --name dev p1.json e1.json p2.json e2.json < /private/path/dev-ed25519.pem
# 验签：输出 payload 原始字节（或 --payload-out FILE）；可要求 key id、kind、channel、version
node workstation/channel/envelope.mjs verify --public-key /path/public.pem --channel dev --kind mac-app e1.json
```

| 规则 | 说明 |
|---|---|
| 退出码 | 0 成功；1 拒绝（签名不对、payload 不合规、文件已存在、私钥不是 Ed25519）；2 用法错误 |
| 不覆盖 | `sign` 的输出文件必须不存在；任一 payload 签不了时一个文件都不写 |
| 验签严格 | 信封只能有 `key`、`payload`、`signature` 三个键；base64 必须规范；签名必须 64 字节；`key` 必须对应给出的公钥 |
| 模块接口 | `keyIdFor(publicKey, name)`、`createEnvelope(payloadBytes, privateKey, name)`、`verifyEnvelope(bytes, publicKey, {keyId, kind, channel, version})`、`checkPayload(bytes, expect)`，失败抛 `EnvelopeError` |

手工核对（`/verify/` 页用同样的步骤）：把信封的 `payload`、`signature` 分别 base64 解码成文件，再
`openssl pkeyutl -verify -pubin -inkey public.pem -rawin -in payload -sigfile sig`。

谁在用：发布工具 `R/vm/lib/stage.mjs`（组装一次发布的全部清单并签名）、`R/lib/steps/publish-vm.sh` 与 `R/vm/vm-check.sh`（公网后检查验签）。启动器 v2（S3）读同样的信封。

测试：`node --test workstation/channel/envelope.test.mjs`（一次性密钥；覆盖格式、篡改、换钥、key id、payload 字段、CLI 的 stdin 私钥与不覆盖、openssl 互验）。
