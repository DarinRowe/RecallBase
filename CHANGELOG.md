# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Complete browser snapshots isolate concurrent revisions with bounded pending staging, replace obsolete parts and legacy aliases atomically, preserve transcript order when timestamps are estimated, and skip unchanged FTS5 rebuilds. Partial imports retain the existing merge behavior.

- Enabled local imports of Genspark projects, channels and threads, preserved attachment `origin` and citation `type`/`matchedText` fields across the native protocol, and classified native host protocol vs retryable store errors with SQLite `busy_timeout`. Updated browser routes for Kimi, NotebookLM, Copilot and Perplexity. The native host accepts full 2 MiB capture segments.

- Accepted Microsoft Copilot's migrated `copilot.cloud.microsoft/chat/conversation/` capture URLs alongside `copilot.com` and `copilot.microsoft.com`, while rejecting `/chat/blocked` error pages.

### Changed

- Switched project license from MIT to the source-available [MIT + NO CLAUDE License (`MITNC-1.0`, `LicenseRef-MITNC-1.0`)](LICENSE).

### Removed

- Removed the Claude Code plugin manifest (`.claude-plugin/plugin.json`) and its release/doc references.

## [0.1.9] - 2026-12-22

### Added

- Added local Google Antigravity history import (`antigravity`) covering CLI (`~/.gemini/antigravity-cli`), Desktop (`~/.gemini/antigravity`), and IDE (`~/.gemini/antigravity-ide`) transcripts with streaming JSONL parsing, subagent filtering, and read-only `conversation_summaries.db` metadata enrichment.

### Changed

- Added the published Firefox Add-ons listing to browser extension installation links.
- Pull requests now require an explicit release-note decision, and one release preparation command moves all accumulated changes while synchronizing version metadata.
- Development, CI, and release packaging now use Bun 1.5.0 with Ahead-of-Time (`compile.aot: true`) standalone CLI executables built natively per release target (reducing cold CLI startup by ~47%, FTS5 search latency by ~22%, streaming JSONL import time by ~45%, and peak search/import memory by ~28–30%) and TypeScript 7.1.2's native Go compiler (cutting full `tsc -b --force` time by ~84% and peak RSS by ~67%).
- Streamlined GitHub Actions CI to a single Linux job with PR change classification, concurrency cancellation, and SHA-pinned actions, while consolidating 5-platform macOS/Windows/Linux native-host and packaging verification into the `Release` workflow (with `dry_run` support) and adding a unified `bun run check` local entrypoint.

### Fixed

- CLI discovery preserves archived conversations and evidence when refreshing a database on another machine or importing from a narrower source root.

- Native browser imports now accept both regional and global Qwen conversations and stay aligned with the extension's current generated-image site contracts.
- Native browser-site contracts now include Gemini's exact `lh3.google.com` Alternate Link relay used for local generated-image caching.
- Native browser-site contracts now include Microsoft Copilot's current `/th/id/*` generated-image path.

### Security

- Compiled CLI artifacts now ignore project-local `.env` and `bunfig.toml` files so untrusted working directories cannot redirect RecallBase storage or alter runtime behavior.

## [0.1.8] - 2026-08-21

### Added

- Native-host installation now automatically discovers established Chromium forks on macOS and Linux, plus existing per-user native-messaging roots on Windows.
- Added persistent explicit registration for nonstandard Chromium forks, including verify and clear operations, so new forks do not require code changes.
- Installed Firefox channels are now reported individually while sharing Mozilla's native-messaging manifest.
- Added local Cursor Desktop and Agent CLI history import from main-agent transcripts with deduplication, incremental updates, and explicit root support.

### Fixed

- Windows compiled CLI and native-host executables now enter the correct mode and complete the health protocol without invalid empty stdout writes.

### Changed

- GitHub Release notes are now generated from the matching changelog version, and stable packaging fails when that entry is missing or empty.
- CI and release smoke tests now exercise compiled native hosts and browser-fork registration across macOS, Linux, and Windows.

### Security

- Cursor imports exclude subagents, thinking, tool and status payloads, terminal and file contents, opaque CLI data, application state, derived indexes, and cloud or background history.

## [0.1.7] - 2026-08-21

### Added

- Added local Pi session import for released v1-v3 JSONL histories with active-branch reconstruction, incremental updates, and official path overrides.
- Added first-party Pi interface research, sanitized fixtures, legacy format coverage, explicit leaf handling, and diagnostics for the incompatible unreleased v4 schema.

### Security

- Pi imports exclude reasoning, tools, shell output, summaries, abandoned branches, and extension messages; file inputs and images are reduced to safe placeholders.

## [0.1.6] - 2026-08-20

### Fixed

- Native-host source installs on macOS and Linux now pin absolute Bun and CLI paths so GUI-launched browsers do not depend on the user's shell `PATH`.
- Windows compiled executables now recognize Bun's Windows virtual entry path when installing the native messaging host.

### Changed

- npm packages now declare the Node 18+ shim requirement and glibc-only Linux prebuilt boundary explicitly.
- CI and release smoke now validate the compiled Windows native-host installation path.

## [0.1.5] - 2026-08-20

### Added

- Added local Grok Build session import from official `updates.jsonl` history while excluding hidden subagents, reasoning, tool payloads, and reverted events.
- Added bounded evidence retrieval around a matched message through `rb open --message <id> --context <0-5>` and the equivalent MCP parameters.

### Changed

- Search snippets now favor windows containing more query terms, and search limits share one validated 1-50 contract across CLI, MCP, and core queries.
- The RecallBase agent skill now follows a narrower query ladder and opens bounded evidence before full conversations.
- CLI subcommand help no longer initializes the local database.

## [0.1.4] - 2026-08-20

### Changed

- Search now preserves Unicode queries and fills token-search gaps with a constrained substring pass.
- Source-filtered search responses now return coverage for the selected source only.
- Large CLI JSON responses now flush completely before the process exits.

### Added

- Added local Kimi Code history import with visible conversation text only; tool payloads, reasoning, and system context remain excluded.

## [0.1.0] - 2026-05-22

### Added

- Local-first CLI `rb` for importing, searching, and recalling AI conversation history.
- Importers for OpenAI Codex CLI, Claude Code, GitHub Copilot, OpenCode, ChatGPT/Claude web exports, and browser extension captures.
- SQLite-backed local store with full-text search.
- MCP server exposing `today`, `search`, `open`, and `sources` tools.
- Browser extension native messaging host support.

[Unreleased]: https://github.com/DarinRowe/RecallBase/compare/v0.1.9...HEAD
[0.1.9]: https://github.com/DarinRowe/RecallBase/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/DarinRowe/RecallBase/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/DarinRowe/RecallBase/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/DarinRowe/RecallBase/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/DarinRowe/RecallBase/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/DarinRowe/RecallBase/compare/v0.1.3...v0.1.4
[0.1.0]: https://github.com/DarinRowe/RecallBase/releases/tag/v0.1.0
