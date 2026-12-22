# Changelog

All notable changes to HERMES TASK OPS are documented here.
Versions follow `MAJOR.MINOR.PATCH`; see [docs/VERSIONING.md](docs/VERSIONING.md).

## [Unreleased]

## [1.2.7] - 2026-12-22

- 修复改代码时旧页面提前刷新、遇到服务重启就停在空白页的问题：页面只在重启后的新服务就绪时再刷新。

## [1.2.6] - 2026-12-22

- 修复晨光模式下卡片顶部“后台”等标签外框右侧被裁切的问题，卡片外框边线也更清晰。
- 晨光模式整体加深强调色和日志语法高亮，文字在白底上的对比度提高到 7:1 以上。
- 点击“所在目录”或“打开目录”会等待资源管理器窗口真正弹出并置顶，已打开的同目录窗口直接提到最前，失败时会提示。
- “已复制”提示改为跟随选中的文字，在选区右下角显示。
- 修复改代码时旧页面提前刷新、遇到服务重启就停在空白页的问题：页面只在重启后的新服务就绪时再刷新。

## [1.2.5] - 2026-12-22

- 完善打开所在目录的置顶显示，资源管理器窗口会先提到最前再恢复普通层级，不会被其他窗口挡住。
- 看板启动时成长记录改为分页读取，数据库较大时也不会把服务卡住；页面每 5 秒核对一次版本，旧页面会自动刷新。

## [1.2.4] - 2026-12-22

- 晨光模式的卡片改回纯白底，去掉绿色、蓝色和紫色渐变叠加，浅色文字看起来不再受底色干扰。
- 打开所在目录或打开目录时直接弹出资源管理器并提到最前面，不再藏在已有窗口后面。
- 修复并发写入时漏掉最终回复、导致轮次一直显示运行且没有收工卡和交付文件卡的问题；按会话兜底补回漏掉的回复。
- 选中文字后自动复制到剪贴板，并在底部提示“已复制”。

## [1.2.3] - 2026-12-22

- 服务启动要恢复任务和扫描记录，等待时间放宽到 60 秒；刚启动的服务在恢复数据期间不会被误判为卡死而重启。

## [1.2.2] - 2026-12-22

- 修复后台进程仍在运行时左栏会话一直显示“运行中”的问题；后台任务不再把会话锁在运行状态，超过时限的后台任务会自动收尾。
- 修复看板服务停止刷新、正在运行的新一轮对话不显示的问题；窗口探测改为异步，不再堵住服务，服务无响应时会自动重启。

## [1.2.1] - 2026-12-22

- 最终交付文件改为独立卡片，放在收工卡右侧；每行紧凑显示文件名、大小和「打开文件」「所在目录」，不再挤在汇总卡里滚动。
- 优化 Agent 运行中的布局：顶部工作条压缩为单行，当前轮次不再重复显示同一段思考，历史轮次默认只留一行摘要，需展开再点。
- 新增自动发布脚本和每分钟检查任务；版本号变化时自动把脱敏代码同步到 GitHub。

## [1.2.0] - 2026-12-22

- 收工卡新增「最终交付文件」：从最终回复里的 MEDIA、行内路径、链接和目录识别现有文件，提供「打开文件」和「打开所在目录」按钮。
- 打开操作只放行看板识别出的最终交付文件及其所在目录；文件不存在或路径不在清单时给出提示。

## [1.1.3] - 2026-12-21

- 左栏不再显示 Hermes 定时自检的一次性会话（如“1+1?”），当前对话框也不会被它抢走。
- 左栏改为保留最近 10 个真实对话框，不再按 24 小时切掉更早的对话。

## [1.1.2] - 2026-12-14

- 晨光模式改用柔和底色，降低大面积纯白，文字和边框更清楚，长时间看着不刺眼。
- 修复晨光模式点击顶部按钮后按钮变白、文字看不见的问题。

## [1.1.1] - 2026-12-14

- 明亮模式加深文字颜色，浅色背景上看得更清楚。
- 版本、时间、运行时长、连接状态排到同一行，运行时长改为一位小数小时。
- 三套配色分别命名为深海、晨光、琥珀，按钮显示当前配色。
- 会话、输出、输入、任务状态等界面文字改用中文。

## [1.1.0] - 2026-12-14

### Added

- A one-click light theme, with dark, light and amber palettes and the choice
  remembered per browser. The growth chart and the terminal/output panes follow
  the active palette instead of staying dark.
- Per-subagent accent colours and numbered tabs so parallel subagents are easy
  to tell apart, plus a `子代理 N` badge in the session list while a child is
  still working.

### Changed

- The toolbar control previously called `密度` is now `布局`.
- The demo dataset uses generic office scenarios (expense summary, meeting
  minutes) instead of domain-specific sample jobs.
- The desktop window title is now `HERMES TAST OPS`; older `HERMES OPS`
  windows are still recognised during migration so no duplicate window opens.

### Fixed

- The HUD no longer shows a task or a session as running after Hermes has
  finished the turn. Running cards are settled when a turn ends, fails, a new
  turn starts, a session ends, or the HUD restarts; the session lamp also stops
  trusting a trailing `tool_calls` message after the turn is closed.
- A working subagent now keeps its parent dialog marked active in the left
  session list, even though the child has its own Hermes session row.
- Manually maximizing a docked window is no longer pulled back by the delayed
  re-placement loop: interactive window commands place the window once, while
  first-open still uses the settling retries.
- The subagent strip no longer leaves a large empty column on the right.

## [1.0.0] - 2026-12-13

### Added

- Single-window live task HUD for Hermes Agent, reading `state.db` and
  `processes.json` without writing to the agent database.
- Session and turn grouping with one card per tool call, including running,
  background, failed and completed states.
- Current-work bar fed by `reasoning_content`, with the latest work visible
  while assistant text is empty.
- Output image extraction from tool results, tool inputs and final replies,
  with a zoomable lightbox.
- Growth view with one card per changed skill, separate `USER.md` and
  `MEMORY.md` cards, 30-day sparklines and a filterable change timeline.
- Subagent switcher with goal, latest work, latest tool, call count, parent
  session and activity-decayed status.
- Automatic single-window opening and reuse through the gateway hook.
- Server-sent events, local-only binding, zero third-party runtime packages
  and no telemetry.
- Comparison of the Hermes dashboard landscape in the README.

### Changed

- Subagent strip uses full-width goal and work lines with a single metadata
  row, avoiding a fixed empty right column.

### Notes

- First public release. Formal versioning and the GitHub release workflow
  start with this tag.

[Unreleased]: https://github.com/pengouy/hermes-task-ops/compare/v1.2.7...HEAD
[1.2.7]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.7
[1.2.6]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.6
[1.2.5]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.5
[1.2.4]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.4
[1.2.3]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.3
[1.2.2]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.2
[1.2.1]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.1
[1.2.0]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.2.0
[1.1.3]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.1.3
[1.1.2]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.1.2
[1.1.1]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.1.1
[1.1.0]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.1.0
[1.0.0]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.0.0
