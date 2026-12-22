# CI Performance & Cost Tuning

Measured with `ci-timing.ts` against `DarinRowe/RecallBase` (public repository; standard GitHub-hosted runners are free, while billed-equivalent minutes and unit prices are tracked using GitHub Actions standard SKU rates as of 2026-11-14 for capacity and cost hygiene).

## Baseline (`n = 50` runs: 40 `CI`, 8 `Release Note`, 1 `Release`)

- **PR wait per commit across workflows**: median **32s**, p90 **42.4s**, max **322s** (`n = 15`)
- **CI workflow wall time**: median **31s**, p90 **42.2s**, max **322s** (`n = 40`)
- **Critical path**: `windows-native-host` in **39 / 40** CI runs (median 28s, p90 37.1s, max 45s; 76.1% setup); `macos-native-host` spiked to **304s** queue wait and subsequently timed out/cancelled after 15m queued on `main`
- **Root causes identified**:
  1. **PR double-triggering**: `ci.yml` used `on: [push, pull_request]` without `push: branches: [main]`, spawning 8 jobs per PR branch push instead of 4.
  2. **Multi-OS runners on every PR/push**: macOS and Windows native-host verification ran on every commit despite multi-OS verification belonging at release time.
  3. **Duplicate Ubuntu job**: `linux-native-host` spun up a second Ubuntu runner just to repeat checkout, Bun setup, install, `typecheck`, `package:cli`, and a <1s native-host check.
  4. **Duplicate tag-triggered release workflow**: `release-smoke.yml` ran 3 OS runners on every `v*` tag alongside `release.yml`'s 5-platform matrix, competing for the 5-job macOS concurrency pool.
  5. **No PR concurrency cancellation, no `timeout-minutes`, no docs-only fast path, and unpinned Action tags**.
  6. **Local test profiling**: `tests/packaging/cli-binary-smoke.test.ts` compiled the AOT binary 3 times per run (1.83s); reusing the compiled binary for `.env`/`bunfig.toml` isolation cut that test from 664ms to 23ms.

## Changes Implemented

1. **Single-job Linux CI (`.github/workflows/ci.yml`)**:
   - Triggers restricted to `push: branches: [main]`, `pull_request`, `merge_group`, and `workflow_dispatch`.
   - PR concurrency cancellation (`cancel-in-progress: true` on PRs only; `main` pushes are keyed per commit SHA and never cancelled).
   - Zero-dependency change classifier (`scripts/ci-classify.mjs`, unit-tested in `tests/packaging/ci-classify.test.ts`) runs on preinstalled Node before `setup-bun`; pure docs PRs skip Bun setup, tests, and packaging while keeping the `ci` check active. Non-PR events, unknown paths, workflows, lockfiles, `skills/`, and `distributions/` always run full.
   - Merged `test` + `linux-native-host` into one `ubuntu-latest` job running the unified local entrypoint `bun run check`, `bun run package:cli`, and compiled Linux native-host verification.
   - All third-party Actions pinned to commit SHAs; explicit `timeout-minutes` on every job.
2. **Multi-OS verification consolidated in `.github/workflows/release.yml`**:
   - Folded macOS/Windows/Linux packaging tests and browser-discovery native-host checks from `ci.yml` and `release-smoke.yml` into `release.yml`'s 5-platform native AOT matrix (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15-intel`, `macos-14`, `windows-latest`).
   - Added `dry_run` input to `workflow_dispatch` so all 5 platforms can be verified on demand without publishing.
   - Removed redundant `.github/workflows/release-smoke.yml`.
3. **Lightweight Release Note check (`.github/workflows/release-note.yml`)**:
   - Switched to `ubuntu-slim`, `fetch-depth: 2` (`RELEASE_NOTE_BASE_REF: HEAD^1`), PR concurrency cancellation, `timeout-minutes: 5`, and SHA-pinned Actions.
4. **Unified local verification (`bun run check`)**:
   - Runs `bun run typecheck && bun run package:agent-skill:check && bun run test` (~2.1s on macOS arm64).

## Platform Coverage Policy & Local Fallback

- **Everyday PR / `main` CI**: Linux (`ubuntu-latest`) — full typecheck, agent-skill distribution check, 207 tests (including packaging and perf), AOT CLI compile, and Linux native-host install/verify.
- **Release / on-demand multi-OS verification**: `Release` workflow runs all 5 native AOT targets (Linux x64/arm64, macOS x64/arm64, Windows x64) on every `v*` tag push and via manual `workflow_dispatch` (`dry_run: true`).
- **Local fallback**: run `bun run check` on your development machine (macOS/Linux/Windows) before pushing.
