# 步骤会话速查

开场给出本票冻结的 LANE.md、当前步骤说明、交接路径和管家附言。只做本步。先读已有交接、本票 `work-item.md` 与已定、所涉仓库的 AGENTS.md（没有就看 CLAUDE.md）。有冲突就指出，不自行放宽要求。

- 从胶囊根看 `repos/<仓>`、`artifacts/` 和 `handoff.md`。改动只在任务仓，证据放胶囊，不提交日志。重入时核对实际 head、未提交改动和前次结果，原样保留现场和用户的全部工作。
- `pf step plan --tier light --repo <仓>` 只列计划；档位另有 fast 和 full。`pf step plan --check-carries` 检查覆盖声明。按计划的 cwd、argv 原样运行；在子目录先切换到该目录，不加会把 cwd 设回仓根的 `--repo`。
- `pf step run --repo <仓> --label <标签> --unit <单元> --expect pass -- <命令> <参数>…`。不涉及单元就省去 `--unit`。预期失败用 `--expect fail`；构建、测试、容器等重活加 `--heavy`；计划标了独占的，用 `--exclusive`。退出码 75 是还没轮到，没有跑，原样再跑一次。可能要排队或跑很久的，把工具的超时设到允许的上限，否则命令先被工具掐断，看不到这个退出码。看实际退出码和 `artifacts/runs/` 日志；管道末端成功、超时、没跑到测试都不是通过。仅记录已脱敏的结果。
- 说明依据、产物、证据号、风险与未决；交接正文存入文件，最后一次 `pf step handoff --status done --body @文件`。失败改用 `fail`，需裁定改用 `ask`，列出问题、选项和建议。不能自己决定放行、返工、停票或收尾。交接、证据和台账一律由工具写入。
