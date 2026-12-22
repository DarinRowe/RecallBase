# Bun 1.5 upgrade and AOT evaluation

Reviewed and benchmarked on 2026-12-21 on macOS arm64 against Bun `1.5.0` (`1.5.0+9749a871a`) and the pre-upgrade RecallBase baseline of Bun `1.4.0` (`@types/bun@1.4.0`, TypeScript `5.9.3`).

## Decision

Upgrade development, CI, and release packaging to Bun `1.5.0` (`"packageManager": "bun@1.5.0"`, `"@types/bun": "^1.5.0"`) and enable Ahead-of-Time compilation (`compile.aot: true`) for standalone `rb` CLI executables.

Key reasons:

1. **Significant real-world CLI speedup**: RecallBase is primarily invoked as a short-lived local CLI (`rb search`, `rb open`, `rb today`, `rb sources`) and native messaging host. AOT reduces end-to-end command latency by **22%–47%** and streaming JSONL import latency by **45%**.
2. **Lower peak memory**: Peak RSS drops **27%–30%** on 5,000-conversation FTS5 search (`33.1 MB -> 24.0 MB`) and bulk import (`72.5 MB -> 51.1 MB`).
3. **Avoids Bun 1.5 JIT binary bloat**: Plain Bun 1.5 `compile` (without `aot`) embeds the full Bun 1.5 binary and swells from `60.8 MB` (`25.2 MB` gzip) to `132.5 MB` (`67.0 MB` gzip). Enabling `aot: true` keeps binaries lean at `55.4 MB` raw (`25.7 MB` gzip).
4. **Native-matrix releases**: Bun 1.5 `compile.aot` only builds for the host OS/architecture and does not cross-compile. Because RecallBase's `release.yml` already runs all five native verification runners (`ubuntu-24.04`, `ubuntu-24.04-arm`, `macos-15-intel`, `macos-14`, `windows-latest`), building and verifying each target natively in the matrix and assembling the unified manifest/checksums/npm shim/Homebrew cask afterwards yields native AOT binaries for every platform with faster end-to-end release builds.

## Measured Benchmarks (macOS arm64)

All binaries were compiled from `apps/cli/src/cli.ts` with `autoloadDotenv: false` and `autoloadBunfig: false`, then benchmarked end-to-end against an isolated `HOME` and a seeded 5,000-conversation / 10,000-message SQLite+FTS5 store.

### Binary Size

| Build | Raw (MB) | Gzip (MB) | Raw vs 1.4.0 | Gzip vs 1.4.0 |
| --- | ---: | ---: | ---: | ---: |
| Bun 1.4.0 (JIT) | 60.83 | 25.21 | baseline | baseline |
| Bun 1.5.0 (JIT) | 132.50 | 66.99 | +117.8% | +165.7% |
| Bun 1.5.0 (AOT) | 55.38 | 25.74 | -9.0% | +2.1% |
| Bun 1.5.0 (AOT + `--trim`) | 38.69 | 17.11 | -36.4% | -32.1% |

### End-to-End CLI Latency (Median)

| Workload | 1.4.0 JIT | 1.5.0 JIT | 1.5.0 AOT | 1.5.0 AOT+trim | AOT vs 1.4.0 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `rb --version` (40 runs) | 10.15 ms | 9.38 ms | **5.40 ms** | 6.33 ms | **-46.8% (1.88x)** |
| `rb --help` (40 runs) | 10.12 ms | 9.33 ms | **5.36 ms** | 6.31 ms | **-47.0% (1.89x)** |
| `rb sources --json` (5k DB, 30 runs) | 11.64 ms | 11.35 ms | **6.93 ms** | 7.88 ms | **-40.4% (1.68x)** |
| `rb open <id> --json` (30 runs) | 13.16 ms | 12.71 ms | **8.98 ms** | 10.01 ms | **-31.7% (1.47x)** |
| `rb today --date ... --json` (30 runs) | 18.47 ms | 20.02 ms | **13.77 ms** | 14.84 ms | **-25.5% (1.34x)** |
| `rb search "评分" --json` (CJK FTS5, 30 runs) | 16.41 ms | 16.50 ms | **12.82 ms** | 13.50 ms | **-21.9% (1.28x)** |
| `rb search "SQLite FTS5" --limit 20 --json` (30 runs) | 20.68 ms | 20.11 ms | **16.02 ms** | 16.56 ms | **-22.5% (1.29x)** |
| `rb import` Kimi Code 16 MB JSONL (8 runs) | 33.24 ms | 27.88 ms | **18.42 ms** | 19.70 ms | **-44.6% (1.80x)** |
| `rb import` Claude Web 5k convs / 10k msgs (5 runs) | 1773.7 ms | 1753.8 ms | **1746.2 ms** | 1739.8 ms | **-1.5% (1.02x)** |

### Peak Memory RSS (`/usr/bin/time -l`, MB)

| Build | `--version` | `search` (5k DB) | `import` Kimi 16 MB | `import` Claude 5k |
| --- | ---: | ---: | ---: | ---: |
| Bun 1.4.0 (JIT) | 18.8 | 33.1 | 51.3 | 72.5 |
| Bun 1.5.0 (JIT) | 16.9 | 24.1 | 45.5 | 69.7 |
| Bun 1.5.0 (AOT) | **16.6** | **24.0** | 51.4 | **51.1** |
| Bun 1.5.0 (AOT + `--trim`) | 16.4 | 24.0 | 50.8 | 51.6 |

## Why `aot: true` without `trim: true` for now

- `aot: true` alone is strictly faster than `aot: true, trim: true` on every startup and query latency metric (by ~0.6–1.0 ms).
- `aot: true` already shrinks the raw binary below Bun 1.4.0 (`55.4 MB` vs `60.8 MB`) and matches gzipped download size (`25.7 MB` vs `25.2 MB`).
- `--trim` is an additional experimental feature-stripping pass with known early Bun 1.5 edge cases (process exit code 70 on trimmed APIs/locales and Windows PE section-count limits). Deferring `trim: true` avoids cross-platform runtime surprises while keeping the option available if archive size becomes a higher priority later.

## Compatibility & Packaging Changes

- `package.json` & `bun.lock`: pinned `"packageManager": "bun@1.5.0"`, `"@types/bun": "^1.5.0"`, and `"typescript": "^7.1.2"` (TypeScript 7 native Go compiler). Existing `bun.lock` format is preserved.
- `tsconfig.base.json`: migrated to TypeScript 7 by removing the removed `baseUrl` option, prefixing `paths` targets with `./`, and setting `"types": ["bun"]`. Full `tsc -b --force` drops from `565.3 ms` / `371.2 MB` RSS (TS 5.9.3) to `91.4 ms` / `122.1 MB` RSS (`6.18x` faster, `-67%` memory), and incremental no-op `tsc -b` drops from `41.8 ms` to `32.1 ms`.
- `scripts/package-cli.ts`: enables `compile.aot: true` by default for host builds, keeps `autoloadDotenv: false` and `autoloadBunfig: false`, retains macOS `codesign --force --sign -`, and rejects non-host `--target` values unless `--no-aot` is explicitly passed.
- `scripts/package-release.ts`: adds `--from-archives=<dir>` to assemble multi-target release manifests, checksums, installer scripts, and release notes from natively built archives.
- `scripts/package-npm.ts`: adds `--platform-only` and `--meta-only` modes so each native runner packs its platform binary package while the shim package lists all five targets.
- `.github/workflows/release.yml`: splits into `prepare` (test + meta shim), 5-platform native `build-and-verify` (AOT build + `codesign --verify --strict` on macOS + native-host and npm shim smoke), and `assemble` (unified release assets + Homebrew cask) before publishing.
