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
   - Folded macOS/Windows/Linux packaging tests and browser-discovery native-host checks from `ci.yml` and `release-smoke.yml` into `release.yml`'s 5-platform native AOT matrix (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15-intel`, `macos-15`, `windows-latest`).
   - Added `dry_run` input to `workflow_dispatch` so all 5 platforms can be verified on demand without publishing.
   - Removed redundant `.github/workflows/release-smoke.yml`.
3. **Lightweight Release Note check (`.github/workflows/release-note.yml`)**:
   - Switched to `ubuntu-slim`, `fetch-depth: 2` (`RELEASE_NOTE_BASE_REF: HEAD^1`), PR concurrency cancellation, `timeout-minutes: 5`, and SHA-pinned Actions.
4. **Unified local verification (`bun run check`)**:
   - Runs `bun run typecheck && bun run package:agent-skill:check && bun run test` (~2.1s on macOS arm64).

## Before / After Measured Comparison

Measured via `ci-timing.ts` (baseline `n = 49` completed runs across 40 `CI` / 8 `Release Note` / 1 `Release`; after `n = 4` `CI` runs: full PR `#29`, `main` push `3639145`, `workflow_dispatch`, and docs-only PR `#30`; small post-change sample shows direction).

| Metric | Before (`n = 49` / `CI n = 40`) | After (`CI n = 4`) | Delta |
| --- | ---: | ---: | ---: |
| `CI` wall median / p90 / max (s) | 31 / 42.2 / 322 | **26.5 / 34.9 / 37** | **-14.5% / -17.3% / -88.5%** |
| `CI` job execution time — full (s) | 28 median / 45 max (`windows-native-host`) | **14–22** (`ci`, single Linux job) | **-21% to -51%** |
| `CI` job execution / wall — docs-only PR (s) | 28 / 31 (ran all 4 OS jobs) | **2 / 11** (`mode=docs`) | **-93% exec / -65% wall** |
| `push` to `main` wall time (s) | 30 median (plus 15m+ macOS queue timeout) | **23** (single full Linux job) | **-23.3% (zero macOS queue risk)** |
| Jobs spawned per PR push (CI + Release Note) | **9** (double-triggered 2×4 CI + 1 Release Note) | **2** (1 `ci` + 1 `release-note` on `ubuntu-slim`) | **-77.8%** |
| Equivalent billed minutes / PR push (if private) | 9 min (5 min single-triggered) | **2 min** | **-77.8%** (-60% vs single) |
| Equivalent USD / PR push (2026-11-14 SKU rates) | $0.174 ($0.090 single-triggered) | **$0.008** (`$0.006` + `$0.002`) | **-95.4%** (-91.1% vs single) |
| Re-run rate (%) | 0% | 0% | 0% |

## Platform Coverage Policy & Local Fallback

- **Everyday PR / `main` CI**: Linux (`ubuntu-latest`) — full typecheck, agent-skill distribution check, 207 tests (including packaging and perf), AOT CLI compile, and Linux native-host install/verify.
- **Release / on-demand multi-OS verification**: `Release` workflow runs all 5 native AOT targets (Linux x64/arm64, macOS x64/arm64, Windows x64) on every `v*` tag push and via manual `workflow_dispatch` (`dry_run: true`).
- **Local fallback**: run `bun run check` on your development machine (macOS/Linux/Windows) before pushing.
