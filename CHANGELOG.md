# Changelog

All notable changes to HERMES TASK OPS are documented here.
Versions follow `MAJOR.MINOR.PATCH`; see [docs/VERSIONING.md](docs/VERSIONING.md).

## [Unreleased]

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

[Unreleased]: https://github.com/pengouy/hermes-task-ops/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/pengouy/hermes-task-ops/releases/tag/v1.0.0
