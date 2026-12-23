# Verify：从远端独立核验发布

读 `handoff.md`、仓规、`artifacts/release-record.json`、批次依据与发版前标签列表。记录中的版本 V 和提交 C 只是待核验的主张。各项都用 `pf step run --label release-verify --expect pass -- <命令>` 留证据，重活加 `--heavy`。每项检查带自己的 `--unit`，改对命令后用同一个 `--unit` 重跑。

1. 核对发布仓、批次和整组固定提交；获取远端标签后确认 C 等于发布仓的固定提交且是当前远端默认分支头或其祖先。
2. 精确匹配远端 V，带注解标签核对剥离后的提交，轻量标签核对本身，必须都是 C。首发前不能已有 V；续发只允许发版前没有 V 或原有行完全未变。比较远端前后列表，所有旧标签及剥离行必须原样保留。
3. 在记录给出的位置独立确认发布说明非空且对应 V。无法核验不算成功。在干净的 C 上执行 `pf step run --heavy --label release-verify --expect pass -- .polyforge/release.sh --verify <V>`，要求退出 0。
4. 写 `artifacts/release-audit.md`，按顺序列事实、命令、证据号和判断。仅全过时写 `artifacts/verified-version.json`，含 version 和 commit，作为部署唯一版本来源。

用 `pf step handoff --status done --body @文件` 指明审计和版本文件。任一失败用 `fail`，明确旧版本文件无效，不修复、不改标签、不部署。
