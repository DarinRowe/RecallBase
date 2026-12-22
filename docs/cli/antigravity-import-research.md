# Antigravity Local History Import Research

Reviewed on 2026-12-21 against Google Antigravity CLI (`agy`) documentation and local persistence artifacts.

## Decision

Add a local `antigravity` importer covering all three Antigravity surfaces through one adapter:

- `~/.gemini/antigravity/` (Antigravity 2.0 desktop app)
- `~/.gemini/antigravity-cli/` (Antigravity CLI `agy`)
- `~/.gemini/antigravity-ide/` (Antigravity IDE)
- `$ANTIGRAVITY_HOME` (optional explicit override for a single custom app data directory)

Each surface stores conversation transcripts at:

```text
<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl
<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
```

and optional SQLite metadata at `<appDataDir>/conversation_summaries.db`.

RecallBase prefers `transcript_full.jsonl` over the truncated `transcript.jsonl`, falls back to `transcript.jsonl` when `transcript_full.jsonl` is absent, streams one conversation per database batch, and reads `conversation_summaries.db` read-only when present.

## Included vs. Excluded Data

Included:
- Conversation ID (`brain/<conversation-id>`), title (from `conversation_summaries.title` when present, otherwise derived from user-visible prompt text), timestamps, optional workspace directory (`workspace_uris`), project ID, surface directory name, and archive flag (`conversations_fts.archived`).
- Direct user-visible text from `USER_INPUT` steps, with Antigravity runtime framing tags (`<USER_REQUEST>`, `<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`) stripped, and media attachments replaced by `[image]`, `[audio]`, `[video]`, or `[file]` placeholders without indexing local file paths.
- User-visible assistant text and `model` identifiers from `PLANNER_RESPONSE` steps that contain `content`.

Excluded:
- Subagent conversations (`parent_conversation_id != ''`, `nesting_depth > 0`, or present in `conversation_parents`).
- Private `thinking`, `tool_calls`, token counts, `SYSTEM_MESSAGE`, `GENERIC` tool output, `CHECKPOINT` compaction summaries, `ERROR_MESSAGE`, binary `conversations/*.db` protobuf blobs, and raw file/media paths.

## Confidence & Resilience

Confidence is `experimental` because Antigravity documents the transcript paths and product directory names while the internal JSONL step record schema is observed from local builds. Missing or unreadable `conversation_summaries.db` degrades cleanly to transcript-only import with a bounded warning diagnostic, and incomplete trailing JSONL lines preserve the complete earlier prefix.
