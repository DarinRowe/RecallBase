# Antigravity Importer Fixture

Sanitized fixture modeled after Google Antigravity's documented local brain transcript layout:

- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`
- `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (compact fallback)
- `<appDataDir>/conversation_summaries.db` (optional SQLite metadata generated dynamically in unit tests)

Default product roots under `~/.gemini/`:

- `antigravity/` (Antigravity 2.0 desktop app)
- `antigravity-cli/` (Antigravity CLI `agy`)
- `antigravity-ide/` (Antigravity IDE)

No real user conversations, paths, or credentials are included.
