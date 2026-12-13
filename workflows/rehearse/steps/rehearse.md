# Rehearse：只在隔离目标演练

读 `handoff.md`、仓规、本票触发原因和管家提供的上次绿演练及落地信息。逐仓固定最新默认分支提交，读取该提交的 `.polyforge/rehearsal.json`。未声明的仓不演练，全部未声明则明确记 none。核准能力与测试环境；仅由项目规程使用一次性测试材料，不读凭据，不触达生产或实际发布。

在各仓固定提交上，将 `PF_REHEARSAL_COMMIT` 设为实际提交，`PF_REHEARSAL_OUT` 设为胶囊内该仓独立结果路径；以声明的 `run.command` 原参数顺序执行 `pf step run --heavy --label rehearsal -- <原 argv>`。核对 `pf-rehearsal-result/1`、每项检查和退出码：0 通过，1 有红，其余或结果不全记 error。不要用部分结果判绿。

写 `artifacts/rehearse/run.json`，逐仓列提交、组装提交、版本、环境指纹、覆盖范围、上次绿以来的落地、检查和证据号。保留所有红和无法判定的原因。用 `pf step handoff --status done --body @文件` 交给 settle 结算；不能完成记录用 `fail`。不问人、不修产品。
