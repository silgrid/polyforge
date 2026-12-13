# Release：只处理管家核准的固定批次

读票原文、已定、`handoff.md`、项目发布规程和管家提供的 `pf run release-object` 结果。须有明确的发版授权。只用最新合格批次的整组提交；不能回退挑旧绿或取浮动分支。拒绝、批次变化、已知红未经有效放行或提交不全，立即交管家。不要查看、记录或传递凭据。

## 发版前

1. 逐仓确认 `.polyforge/release.sh` 的唯一归属，列出所有候选；无或多于一个均停。先确认规程支持 `--verify`，且 `--help` 声明 `--pins`。用 `pf step run --label release-check -- <命令>` 记录核对过程。
2. 将批次依据存入 `artifacts/release-batch.json`；`artifacts/release-pins.json` 写 batch 和 repos（仓名到提交的完整映射）。逐仓确认固定提交仍在远端默认分支历史，记录当时默认分支头。发布仓必须在映射中，工作树干净并停在对应提交。
3. 首次运行前用 `git ls-remote --tags origin` 保存远端完整标签列表到 `artifacts/pre-release-tags.txt`，包括剥离行，重入不覆盖。先查固定提交已认领的版本和远端产物：多个版本、标签移动或意外的新版本都停；已完整发布的版本直接采用，未完成只允许由原规程续同一版本，不能另发。
4. 首发对照上次发布到该提交的变化检查 README、安装和升级说明。只有已定中指明文件和行的【照发】可例外，记录原话；其他不符项先报告，不在这里改文档。

## 执行与交接

在发布仓只按项目规程前台执行一次，票上明确指定的版本增量才原样传入，否则省去。共享 AIHub 先于 Bundle；内置 AIHub 随 Bundle。不要跳检查、强制覆盖或自行拆开步骤。

```sh
pf step run --heavy --label release --expect pass -- .polyforge/release.sh [增量] --pins ../../artifacts/release-pins.json
```

采用已有版本时用 `pf step run --label release -- <项目的只读核验命令>` 留存采用证据，不为取证重复发布。读取日志，核对 version、commit、notes 和固定提交。非零或中断先查远端事实，报告已存在的标签、镜像或发布页，不清理、不盲重试。认领前阻塞交接 `ask`，认领后失败用 `fail`。

写 `artifacts/release-record.json`：version、commit、default_branch、batch、pins、origin_head_at_release、notes、repo、pre_release_tags_file、resumed。用 `pf step handoff --status done --body @文件` 给出上述路径和证据号。由下一步独立核验，不部署。
