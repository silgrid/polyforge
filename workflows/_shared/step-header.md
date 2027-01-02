# 步骤会话速查

开场给出本票冻结的 LANE.md、当前步骤说明、交接路径和启动智能体附言。只做本步。先读已有交接、本票 `work-item.md` 与已定、所涉仓库的 AGENTS.md（没有就看 CLAUDE.md）。有冲突就指出，不自行放宽要求。

- 从胶囊根看 `repos/<仓>`、`artifacts/` 和 `handoff.md`。改动只在任务仓，证据放胶囊，不提交日志。重入时核对实际 head、未提交改动和前次结果，原样保留现场和用户的全部工作。
- `pf step plan --tier light --repo <仓>` 只列计划；档位另有 fast 和 full。`pf step plan --check-carries` 检查覆盖声明。按计划的 cwd、argv 原样运行；在子目录先切换到该目录，不加会把 cwd 设回仓根的 `--repo`。
- `pf step run --repo <仓> --label <标签> --unit <单元> --expect pass -- <命令> <参数>…`。不涉及单元就省去 `--unit`。预期失败用 `--expect fail`；构建、测试、容器等重活加 `--heavy`；计划标了独占的，用 `--exclusive`。退出码 75 是还没轮到，没有跑，原样再跑一次。看实际退出码和 `artifacts/runs/` 日志；管道末端成功、超时、没跑到测试都不是通过。仅记录已脱敏的结果。
- **可能超过 10 分钟的命令（算上排队）放后台跑。** 单次工具调用仍受 Harness/shell 超时与重活排队限制；正在跑的 `pf step run` 期间不触发静默误判，但除此之外单次工具调用满 30 分钟会向票管家发 `step.stalled`（正式步骤由步骤预算兜底，被叫醒成员会直接关闭）。把这条 `pf step run …` 写进 `$TMPDIR/long.sh`，一个文件一条命令，几条同时跑就各起一个名字。分两次调用：

  ```sh
  # 起：马上返回
  bash -mc '{ bash "$TMPDIR/long.sh"; echo "退出码 $?"; } > "$TMPDIR/long.out" 2>&1 < /dev/null &' 2>/dev/null
  # 等：一次最多 9 分钟；没看到「退出码」就再等一次
  for i in $(seq 180); do grep -q '^退出码' "$TMPDIR/long.out" && break; sleep 3; done; cat "$TMPDIR/long.out"
  ```

  看到「退出码」那一行才算跑完，它上面一行有证据号和日志路径。等的时候可以做别的事；结束回复或交接前，先等到结果：步骤一结束，主机就停掉后台的命令，那次检查没有证据。
- 说明依据、产物、证据号、风险与未决；交接正文存入文件，最后一次 `pf step handoff --status done --body @文件`。失败改用 `fail`，需裁定改用 `ask`，列出问题、选项和建议。不能自己决定放行、返工、停票或收尾。交接、证据和台账一律由工具写入。
- `pf help here` 列出这台主机现在有的智能体、技能、工作流、自动化任务和 topic（包括用户自建的）；`pf help here <种类> <名字>` 查看详情和用法。
