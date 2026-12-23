---
name: hermes-task-ops
description: "Run a live single-window operations HUD for Hermes Agent."
version: 2.3.10
author: Hermes Task Ops contributors
license: MIT
metadata:
  hermes:
    tags: [hermes, monitor, dashboard, observability, subagents]
---

# HERMES TASK OPS

A local, zero-dependency operations HUD for Hermes Agent. It reads the Hermes session
store in read-only mode and shows live tasks, agent reasoning, images, skill and user-profile
growth, and switchable subagents in one persistent window.

Use this skill when the user wants to:

- watch Hermes working in real time without reading the terminal transcript;
- see which tool is running, in which session and turn, and what it is doing;
- inspect output images from the current or previous turn;
- review how the agent's skills and memory have evolved over time;
- switch between several parallel subagents and see each one's current work.

## Requirements

- Node.js 22.5 or newer.
- Hermes Agent with a local `state.db` in `$HERMES_HOME` or the default Hermes home.
- Windows for the automatic app window and window placement. The web UI is portable.

## Quick start

From the skill directory:

```bash
node bin/ensure-server.js --open
```

Or on Windows, double-click `启动看板.cmd`.

Open `http://127.0.0.1:7318` if the window does not appear.

## Commands

```bash
node bin/ensure-server.js --open     # start, open or focus the single window
node bin/ensure-server.js            # service only
npm run install-hook                 # auto-open on future Hermes tasks
npm run remove-hook                  # remove the gateway hook
npm run demo                         # inject demo data, clears after 30 seconds
npm run demo:clean                   # clear demo data
npm test                             # syntax, shared-scope and parser checks
node --no-warnings bin/test-hermes.js # store behaviour checks
curl http://127.0.0.1:7318/api/health
```

## What the HUD shows

- **Current work bar**: the latest `reasoning_content` or visible assistant text for the
  running turn, kept to one line; click the text to expand. The latest turn does not repeat
  the same text in its turn header, and older turn notes stay collapsed to one line unless
  clicked. Click the session name to pin that session.
- **Task cards**: one per tool call, with title, elapsed time, progress, status, output and
  input. Background tasks are tagged; subagent delegations show their child count.
- **Turns**: grouped by user prompt, newest expanded. A completed turn shows a done card
  with counts, file edits, work notes and output images, plus a separate “最终交付文件” card
  immediately on its right. The card lists existing files/folders from the final reply
  (`MEDIA:`, inline paths or links) with “打开文件” and “所在目录” buttons; `/api/open` only
  accepts collected deliverable paths.
- **Growth**:
  - one card per changed skill with change counts, action breakdown and a 30-day sparkline;
  - `USER.md` and `MEMORY.md` cards with current entries, characters and change history;
  - a timeline filterable by all records, user profile, notes or a single skill.
- **Subagents**: when multiple children are running under the same parent session, a
  switch bar shows tabs, goal summary, state, elapsed time, latest work, latest tool and
  parent session.
- **Navigation**: follow mode, persisted session filter, all-sessions view, grouped view,
  search, density and hidden sessions. The session rail keeps the 10 most recently active
  real dialogs and hides Hermes `oneshot` internal probes such as `1+1?`.

## Installation as a skill

The repository root is the skill directory. Clone it into the Hermes skills directory:

Windows:

```powershell
git clone https://github.com/pengouy/hermes-task-ops.git "$env:LOCALAPPDATA\hermes\skills\hermes-task-ops"
```

macOS / Linux:

```bash
git clone https://github.com/pengouy/hermes-task-ops.git ~/.hermes/skills/hermes-task-ops
```

Then load `hermes-task-ops` in Hermes. Install the optional gateway hook with
`npm run install-hook` and restart the gateway once.

## Versioning and releases

The repository uses `MAJOR.MINOR.PATCH`; the single source is `VERSION`, copied to
`package.json`, this skill's `version` field, the UI badge and `/api/health.version`.

- Small fixes and copy: patch (`npm run release:patch`).
- New backward-compatible capability: minor (`npm run release:minor`), explicitly
  confirmed.
- Breaking API, data, schema or config change: major (`npm run release:major`), requires
  `--breaking` and a written `BREAKING CHANGE`.

`npm run release` defaults to a patch. The script requires a clean `main`, runs both test
suites, commits the version change, creates an annotated tag and pushes it. The tag
triggers `.github/workflows/release.yml`, which creates the GitHub Release. Use
`npm run release:tag` only for the initial version already recorded in `VERSION`.

## Architecture

| Path | Role |
|---|---|
| `server/hermesdb.js` | Read-only SQLite access and process checkpoints. |
| `server/store.js` | Session, turn and task model; subagent linking; growth aggregation. |
| `server/index.js` | HTTP, SSE and static file serving. |
| `server/window.js` | Single-window open, focus and deduplication. |
| `public/app.js`, `public/colorize.js` | Shared-scope browser HUD. |
| `hook/` | `gateway:startup` and `agent:start` event hook. |

The server reads new message ids, builds deltas and streams them over SSE. It never writes
to `state.db` and never sends data off the machine.

## Configuration

Edit `config.json`:

- `port` (default `7318`)
- `hermesHome` (empty means `$HERMES_HOME`)
- `pollMs`, `maxSessions` (default 10 recent dialogs), `backfillTurns`
- `dock.mode`, `dock.enabled`
- task limits and output limits

## Verification

A healthy instance returns JSON from `/api/health` with `dbOk: true`. Confirm exactly one
window with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File bin/dock-window.ps1 -Title "HERMES TAST OPS" -Mode probe
```

Expected output: `found=1`.

For page-level UI checks, load `/?v=<timestamp>` in a browser harness to avoid a stale
`index.html`; do not judge a window that is minimized or fully occluded.

## Notes

- The database is treated as read-only. Runtime files (`state.json`, logs, PID files) are
  local and ignored by Git.
- Approval prompts are not present in `state.db`; affected tools show as running.
- Growth history comes from `memory` and `skill_manage` tool calls. No extra instrumentation
  is required.
- The monitor is Windows-first for its app window but the HTTP UI works on any OS with a
  modern browser.
