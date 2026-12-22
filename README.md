# HERMES TASK OPS

**A single-window, zero-dependency live operations monitor for [Hermes Agent](https://github.com/NousResearch/hermes-agent).**

HERMES TASK OPS reads the local Hermes session store in read-only mode and turns it into a
real-time HUD: dark or light, what the agent is doing right now, which tools are running, which
session and turn they belong to, what images were produced, how the agent's skills and
memory are growing, and what each subagent is working on.

No cloud service, no database writes, no third-party runtime packages.

[![GitHub release](https://img.shields.io/github/v/release/pengouy/hermes-task-ops?display_name=tag)](https://github.com/pengouy/hermes-task-ops/releases)
[![License: MIT](https://img.shields.io/github/license/pengouy/hermes-task-ops)](https://github.com/pengouy/hermes-task-ops/blob/main/LICENSE)

![HERMES TASK OPS screenshot](docs/screenshot.png)

![HERMES TASK OPS light theme](docs/screenshot-light.png)

## Why this exists

Hermes is capable of running many tool calls, long background jobs and parallel subagents.
While that happens, the terminal transcript is not a good operations view. This project keeps
one always-available window on the desktop and answers four questions at a glance:

1. What is running right now, and in which session and turn?
2. What is the agent thinking or saying while it works?
3. What did this turn produce, including images and a final summary?
4. How have the agent's skills, user profile and notes changed over time?

## Features

### One window, task-aware

- Opens automatically when a Hermes task starts, with a gateway hook.
- Keeps exactly **one** `HERMES TAST OPS` window. Existing windows are reused and focused instead
  of spawning more.
- Has three named palettes: 深海 (Deep Sea, dark), 晨光 (Dawn, light) and 琥珀 (Amber), with the choice remembered per browser.
- Closing it mid-task is safe; the next task or turn brings it back.

### Live task cards

- Each tool call gets a card with tool name, command/title, elapsed time, progress, status,
  input and output.
- Sessions are grouped into turns. The latest turn expands; older turns stay collapsed.
- Running, succeeded, failed and background tasks are visually distinct.
- Background processes are checked against Hermes `processes.json` without killing or
  changing them. A long-lived background process does not keep its dialog marked busy, and
  stale background cards are closed after the configured time limit.

### Agent work visibility

- Hermes often leaves assistant `content` empty while calling tools. The HUD reads
  `reasoning_content` and shows the real working narrative in a current-work bar and under
  each turn.
- A finished-turn card includes the work log and every output image.

### Images

- Extracts image paths from tool results, tool inputs (`image_url`, `image_path`, `file`,
  `screenshot`) and assistant messages.
- Images from the final reply (`MEDIA:` or a local path) are attached to the turn's done card.
- The lightbox supports wheel zoom, drag, fit, 1:1 and keyboard navigation.

### Growth, by skill and by profile

The **Growth** view is part of the same window, not a second application.

- **Skills**: one card per skill that has ever been created or changed, with total changes,
  action breakdown, last change time and its own 30-day sparkline. Click a skill to filter
  the timeline to that skill.
- **User profile**: a `USER.md` card with current entries, characters, change count and a
  30-day sparkline.
- **Notes**: a `MEMORY.md` card with the same treatment.
- **Timeline**: filter by all records, user profile, notes or one skill. Each row shows the
  operation, content, status and source session; click a row to expand it.

All growth data comes from `memory` and `skill_manage` tool calls already stored in
`state.db`. No extra instrumentation is required.

### Multiple subagents, switchable

When several child agents are running for the same parent session, a **Subagents** strip
appears below the current-work bar.

- One tab per child, with goal summary, state and elapsed time.
- Selecting a tab shows the child's full goal, latest `reasoning_content`, latest tool and
  tool-call count, plus a clickable parent session.
- State decays with activity: running, possibly stuck, possibly lost, finished. A dead child
  is not shown as green forever.

### Operations conveniences

- Session filter and follow mode, persisted across reloads.
- Full-session view with session labels on every turn.
- Grouped view for watching several sessions at once.
- Search, density switch, hidden sessions, event ticker and system CPU/GPU/RAM gauges.
- Right-bottom dock or maximized mode.

## How it compares

The Hermes ecosystem already has broad workspaces and telemetry dashboards. This table
reflects the public READMEs checked on **2026-12-13**; stars are approximate and change.
`Partial` means the capability exists in a different form or needs extra setup. `No` means
the public README does not describe it, not that it is impossible. "Read-only" means the
monitor does not write to the Hermes `state.db`; it still writes its own local state and log
files.

| Project | Main focus | Task and turn cards | Live reasoning | Output images | Skill/profile growth | Subagent switching | Auto one window | Zero-dep and read-only |
|---|---|---|---|---|---|---|---|---|
| **HERMES TASK OPS** | Live operations HUD | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| [Hermes HUDUI](https://github.com/joeynyc/hermes-hudui) (1.9k) | 19-tab memory, health and control workspace | Partial | Partial | No | Partial | No | No | No |
| [Hermes Control Interface](https://github.com/xaspx/hermes-control-interface) (904) | Chat, terminal, files, cron and swarm control | Partial | Partial | No | Partial | Yes | No | No |
| [Hermes Studio](https://github.com/JPeetz/Hermes-Studio) (435) | React workspace, crews, cron and approvals | Partial | Partial | No | Partial | Yes | No | No |
| [TokenTelemetry](https://github.com/VasiHemanth/tokentelemetry) (392) | Tokens, cost, traces and reasoning across agents | Partial | Yes | No | Partial | Yes | No | No |
| [Claude Code Agent Monitor](https://github.com/hoangsonww/Claude-Code-Agent-Monitor) (1.3k) | Claude, Codex and Cursor fleet monitoring | Yes | Yes | No | Partial | Yes | No | No |
| [agenttrail](https://github.com/sodiumsun/agenttrail) (1.1k) | Live project map for coding agents | Partial | No | No | No | Yes | No | Yes |

### The niche this project fills

Most existing Hermes dashboards are **workspaces or control centers**: chat, terminal,
files, cron, approvals, memory editing or cost analytics in many tabs. TokenTelemetry is a
**telemetry** view; Claude Code Agent Monitor and agenttrail are **fleet or project maps**.
HERMES TASK OPS takes a deliberately narrower path:

- **Task-first, not workspace-first.** The main view is one card per tool call, grouped into
  turns and tied to the session that produced it. You can see what ran, what is still
  running, and what the turn delivered without opening a chat panel.
- **Hermes-native and read-only.** It reads `state.db` and `processes.json`, uses only Node
  built-ins, has no React build, no Postgres bridge and no telemetry. The auto-open hook
  affects only the local window; it does not write to the agent database.
- **The working narrative is visible.** Hermes often leaves assistant `content` empty while
  calling tools. The HUD surfaces `reasoning_content` in the current-work bar and per turn,
  instead of showing only tool names and exit codes.
- **One window that opens itself.** A gateway hook starts the service and opens exactly one
  app window on task start; repeated starts focus the existing window. The other dashboards
  are browser tabs or apps you open and manage yourself.
- **Growth is a first-class view.** Each changed skill gets its own card, action breakdown
  and 30-day sparkline; `USER.md` and `MEMORY.md` have separate cards and timelines. This is
  more specific than a memory or skills browser tab.
- **Subagents are switchable, not just counted.** A strip lists each child with its goal,
  latest work, latest tool, call count and parent. You can switch children without hunting
  through logs.
- **Output images stay attached.** Images extracted from tool results and the final reply
  appear on the turn's done card with a lightbox.
- **Final deliverables open in one click.** A separate card appears immediately to the right
  of the done card and lists existing files and folders named in the final reply (`MEDIA:`,
  inline paths or links). Each compact row has “打开文件” (open with the default app) and
  “所在目录” (reveal in Explorer). The open API only accepts paths that the monitor itself
  collected as deliverables.
- **Running view stays readable.** While an agent works, the top work bar is one line and
  can be clicked to expand; the active turn does not show the same reasoning text again.
  Older turns keep a one-line summary that expands on click, leaving room for task cards.
- **Light theme keeps cards plain.** In the 晨光 theme every card uses a plain white
  background without colored gradients, and text/accent colors are darkened so contrast on
  white stays high. Tag frames keep their full border even in narrow columns.
- **Direct folder popup.** “所在目录” / “打开目录” waits until an Explorer window for the
  target folder is actually open and raises it to the top; if that folder is already open,
  the existing window is brought forward instead of opening a duplicate.
- **Select to copy.** Selecting text copies it to the clipboard automatically and shows a
  small “已复制” toast at the bottom-right corner of the selected text.
- **Missed final replies are reconciled.** If a concurrent write makes a final reply skip
  the global message cursor, the monitor checks per-session tails and still closes the turn
  with its done card and deliverables card.

### Trade-offs

- **No token or cost analytics.** TokenTelemetry and HUDUI are the better choice for spend
  analysis; this project intentionally reads local task state only.
- **Not a chat or control surface.** HUDUI, Hermes Control Interface and Hermes Studio offer
  chat, terminal, file editing, cron and approval flows. This project does not.
- **Windows-first window helper.** The HTTP UI is portable, but the single app window and
  placement script target Windows. Node.js 22.5 or newer is required.

## Quick start

### Requirements

- Windows 10/11 for the automatic Edge/Chrome app window and window placement script.
- Node.js **22.5 or newer** (`node:sqlite` is required).
- A local Hermes Agent installation with `state.db` under `%LOCALAPPDATA%\hermes` or
  `$HERMES_HOME`.

The HTTP server and SQLite reader are platform-neutral. On macOS/Linux, open
`http://127.0.0.1:7318` in a browser; the Windows window helper is optional.

### Run

```bash
git clone https://github.com/pengouy/hermes-task-ops.git
cd hermes-task-ops
node bin/ensure-server.js --open
```

On Windows you can also double-click `启动看板.cmd`.

The first run creates `state.json`, `server.log` and, after the hook is installed,
`hook.log`. These are local runtime files and are ignored by Git.

### Install as a Hermes skill

Hermes loads skills from the profile's `skills/` directory.

Windows:

```powershell
git clone https://github.com/pengouy/hermes-task-ops.git "$env:LOCALAPPDATA\hermes\skills\hermes-task-ops"
```

macOS / Linux:

```bash
git clone https://github.com/pengouy/hermes-task-ops.git ~/.hermes/skills/hermes-task-ops
```

Then load the skill from Hermes, or run it directly:

```bash
cd ~/.hermes/skills/hermes-task-ops
node bin/ensure-server.js --open
```

### Automatic window on task start

Install the gateway hook:

```bash
npm run install-hook
```

The hook is copied to the Hermes hooks directory. It runs on `gateway:startup` and
`agent:start`; it starts the service quietly at gateway startup and opens one window when a
task begins. Restart the Hermes gateway once after installing. Remove it with:

```bash
npm run remove-hook
```

## Versioning and releases

The version lives in [`VERSION`](VERSION) and is copied to `package.json`, `SKILL.md`,
the header badge and `/api/health.version` by the release script. The scheme is
`MAJOR.MINOR.PATCH`.

- **Small change** (fix, copy, docs, visual polish): bump the last digit, for example
  `1.0.0` to `1.0.1`.
- **Medium change** (new backward-compatible feature): bump the second digit and reset
  the last, for example `1.0.1` to `1.1.0`. This needs `--confirm-minor`.
- **Large or breaking change** (API, schema, config or workflow break): bump the first
  digit and reset the rest, for example `1.1.0` to `2.0.0`. This needs
  `--confirm-major --breaking` and a written `BREAKING CHANGE`.

`npm run release` is the safe default and performs a patch release. Medium and large
bumps are deliberately explicit and conservative.

```bash
npm run version:show
npm run version:check
npm run release:patch
npm run release:minor
npm run release:major
npm run release:tag       # tag the current VERSION, used for the initial 1.0.0
```

A release requires a clean `main`, runs both test suites, updates the version copies,
commits `chore(release): vX.Y.Z`, creates an annotated tag and pushes it. The tag push
triggers `.github/workflows/release.yml`, which runs the tests again and creates the
GitHub Release with generated notes. Full rules and guardrails are in
[docs/VERSIONING.md](docs/VERSIONING.md).

## How it works

| Layer | Responsibility |
|---|---|
| `server/hermesdb.js` | Read-only `node:sqlite` access to `state.db`, plus `processes.json`. |
| `server/store.js` | Builds sessions, turns and task cards; links subagents; tracks live reasoning, images and growth. |
| `server/index.js` | HTTP API, Server-Sent Events stream, static files, window API. |
| `server/window.js` | Opens, focuses and deduplicates the single browser app window. |
| `public/` | The HUD: HTML, CSS and two shared-scope scripts. |
| `hook/` | Hermes gateway event hook that starts the service and opens the window. |

Data flow: Hermes writes `state.db`; the monitor reads new rows by id; the store emits deltas
over SSE; the browser updates cards without polling a full page.

The server binds to `127.0.0.1` by default. It never writes to `state.db` and never sends
session content anywhere.

## Configuration

Copy or edit `config.json`:

| Key | Default | Meaning |
|---|---:|---|
| `port` | `7318` | HTTP port. Kept separate from other local dashboards. |
| `hermesHome` | `""` | Empty means `$HERMES_HOME` or the default Hermes home. |
| `pollMs` | `700` | Database poll interval in milliseconds. |
| `sessionWindowHours` | `24` | Subagent follow window; the dialog rail is not limited by it. |
| `maxSessions` | `10` | Number of most recently active real dialogs kept in the rail. |
| `backfillTurns` | `3` | Turns replayed per session after a restart. |
| `maxTasksPerSession` | `400` | Per-session task cap. |
| `maxTasksGlobal` | `3000` | Global task cap. |
| `maxPersistTasks` | `800` | Tasks kept in the local state snapshot. |
| `autoOpenWindow` | `false` | When false, the gateway hook decides when to open. |
| `dock.enabled` | `true` | Use the right-bottom dock mode. |
| `dock.mode` | `maximized` | `maximized` or `corner`. |

## Verify

```bash
npm test
node --no-warnings bin/test-hermes.js
curl http://127.0.0.1:7318/api/health
```

`npm test` covers syntax, shared-scope safety, progress parsing and colour rules.
`bin/test-hermes.js` feeds synthetic messages through the store and asserts task, turn,
image, growth, session-isolation and subagent behaviour.

## Privacy and security

- `state.db` is opened read-only.
- The server binds to `127.0.0.1` and has no telemetry.
- No session contents, prompts or images are committed to this repository.
- `state.json`, logs and runtime PID files are ignored.
- Tool outputs can contain sensitive data. Treat the HUD like the Hermes transcript itself.

## Limitations

- Window placement and the app-mode window are Windows-first. The web UI works elsewhere.
- Approval prompts are not exposed by `state.db`; those tools appear as running.
- The session rail keeps the 10 most recently active real dialogs, regardless of age.
  Hermes internal one-shot check sessions (for example the periodic `1+1?` probe) are not shown.
- Token and cost analytics are not included. The monitor reads local state and does not
  estimate remote API pricing.

## License

MIT. See [LICENSE](LICENSE).
