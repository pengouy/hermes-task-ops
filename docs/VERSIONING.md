# Versioning and release process

HERMES TASK OPS uses a three-part version: `MAJOR.MINOR.PATCH`.

> 2026-12-23 起版本号重新从 `1.0.0` 起算（之前的 `1.2.x` 历史记录保留在 CHANGELOG）；小更新加第三位，
> 中更新加第二位，大更新加第一位。
>
> **末位不设限**：第三位 PATCH 只增不减、不会因为到 10 就进位。例如 `2.4.9` 的下一个小更新是
> `2.4.10`，再下面是 `2.4.11`、`2.4.12`…… `2.4.99` 之后是 `2.4.100`，始终不变成 `2.5.0`；
> 只有中更新（增删 3.5%~7%）才加第二位并把末位重置为 0，大更新才加第一位。
> 安卓 versionCode 统一按 `大*100000000 + 中*1000000 + 末位` 计算，末位同样不进位。

The version is stored once in [`VERSION`](../VERSION). The release script copies it to
`package.json`, the `version:` field in `SKILL.md`, and the version badge in
`public/index.html`; the server reads the same file and exposes it as
`/api/health.version`. Do not edit those copies by hand.

## What each part means

| Change (by diffstat % of current code) | Bump | Example |
|---|---|---|
| Patch: 增删 < 3.5% (fix, copy, style) | Patch, last digit | `1.4.0` to `1.4.1` |
| Minor: 增删 3.5% ~ 7% | Minor, second digit, reset patch | `1.4.1` to `1.5.0` |
| Major: 增删 >= 7% or breaking change | Major, first digit, reset minor and patch | `1.5.0` to `2.0.0` |

Classify by **impact on existing users**, not by the number of files or lines. When in
doubt, use a patch release. Minor and major bumps are deliberately conservative:

- A **minor** release requires `--confirm-minor`. The npm shortcut includes it.
- A **major** release requires `--confirm-major --breaking`, and the changelog or
  `--note` must contain `BREAKING CHANGE`. The npm shortcut includes the flags, but
  the release still refuses without the written breaking-change note.
- `npm run release` is the safe default and performs a patch release.

## 版本号的量化确定流程（每次改动必须执行）

版本号不是先写再改，而是先量后定、最后锁定：

1. **改代码前**：`node scripts/diffstat.js --snapshot` 把当前代码存为基线（`.release-snap/`，本地目录，不进发布包）。
2. **改完代码后**：`node scripts/diffstat.js` 输出改动文件数、增删行数、占当前代码（%），并按改动比例给出建议级别：
   - 大更新（major）：增删合计占当前代码 **≥ 7%**，或破坏性变更（接口、数据格式、配置不兼容）；
   - 中更新（minor）：增删合计占当前代码 **3.5% ~ 7%**；
   - 小更新（patch）：增删合计占当前代码 **< 3.5%**。
   - 比例和性质判断取较高级别；破坏性变更一律大更新。
3. **锁定版本号**：按结论修改 `VERSION`（并同步 `package.json`、`public/index.html` 徽标、CHANGELOG），
   然后执行 `node scripts/diffstat.js --lock` 把这一版存为新基线。交付前 `--lock` 必须跑过。

同一次交付中途不要反复改版本号；如果改动量或性质发生变化，重新跑 `diffstat` 并说明新的依据。

## Commands

```bash
npm run version:show                  # show current and next versions
npm run version:check                 # verify all copies match VERSION
npm run release                      # patch, the default
npm run release:patch                # patch
npm run release:minor                # minor, guarded by --confirm-minor
npm run release:major                # major, guarded by --confirm-major --breaking
npm run release:tag                  # tag the current VERSION without bumping
```

Useful flags:

- `--dry-run` prints the next version and changes without writing anything.
- `--note "..."` adds a release note to the changelog draft.
- `--no-push` is refused: every local version must be pushed to GitHub.
- `--skip-tests` is intentionally not supported; the release tests must pass.

On a host where the default GitHub edge is unreachable, set the environment variable
`GITHUB_RESOLVE_IP` to a reachable GitHub HTTPS address before a release. The script
passes it to git as `http.curloptResolve` for the push. This is a network workaround, not
part of the version scheme.

## What a release does

1. Verifies the current version and all copies agree.
2. Requires a clean working tree on `main`.
3. Runs `npm test` and `node --no-warnings bin/test-hermes.js`.
4. Applies the guard for the selected bump size.
5. Updates `VERSION`, `package.json`, `SKILL.md` and the UI version badge.
6. Inserts a dated changelog section if one does not exist.
7. Commits `chore(release): vX.Y.Z` and creates an annotated tag `vX.Y.Z`.
8. Pushes `main` and the tag.

The tag push triggers `.github/workflows/release.yml`. The workflow runs the test suite
again and creates a GitHub Release. The release notes come from the matching
`CHANGELOG.md` section, so write that section as a short, plain Chinese summary before
tagging. A release is not complete until the tag and GitHub Release are visible.

## Initial release

`1.0.0` is already recorded in `VERSION` and the changelog. To publish the initial tag
from a clean `main` branch:

```bash
npm run release:tag
```

Later changes use `release:patch`, `release:minor` or `release:major`.
