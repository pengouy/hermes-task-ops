# Versioning and release process

HERMES TASK OPS uses a three-part version: `MAJOR.MINOR.PATCH`.

The version is stored once in [`VERSION`](../VERSION). The release script copies it to
`package.json`, the `version:` field in `SKILL.md`, and the version badge in
`public/index.html`; the server reads the same file and exposes it as
`/api/health.version`. Do not edit those copies by hand.

## What each part means

| Change | Bump | Example | Release command |
|---|---|---|---|
| Small change: bug fix, copy, docs, tests, visual polish, small refactor without new behavior | Patch, last digit | `1.0.0` to `1.0.1` | `npm run release:patch` |
| Medium change: new backward-compatible feature, view, endpoint or config option | Minor, second digit, reset patch | `1.0.1` to `1.1.0` | `npm run release:minor` |
| Large change: breaking API, data schema, config or workflow; removal or rename | Major, first digit, reset minor and patch | `1.1.0` to `2.0.0` | `npm run release:major` |

Classify by **impact on existing users**, not by the number of files or lines. When in
doubt, use a patch release. Minor and major bumps are deliberately conservative:

- A **minor** release requires `--confirm-minor`. The npm shortcut includes it.
- A **major** release requires `--confirm-major --breaking`, and the changelog or
  `--note` must contain `BREAKING CHANGE`. The npm shortcut includes the flags, but
  the release still refuses without the written breaking-change note.
- `npm run release` is the safe default and performs a patch release.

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
