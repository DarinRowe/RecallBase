import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalDatabase } from "@recallbase/core";
import type { ImportBatchInput } from "@recallbase/core";
import type { SourceDiscoveryResult, SourceImporter } from "../src";
import { createAntigravityImporter, extractUserVisibleText } from "../src/antigravity/importer";
import { importWithRegistry } from "../src/common/importer";

const fixtureRoot = resolve(import.meta.dir, "../../../tests/fixtures/importers/antigravity");
const tempDirs: string[] = [];
const originalAntigravityHome = process.env.ANTIGRAVITY_HOME;

afterEach(async () => {
  if (originalAntigravityHome === undefined) delete process.env.ANTIGRAVITY_HOME;
  else process.env.ANTIGRAVITY_HOME = originalAntigravityHome;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Antigravity importer", () => {
  test("imports only user-visible prompts and assistant text while excluding internal logs", async () => {
    const importer = createAntigravityImporter();
    const discovery = await importer.discover({ roots: [fixtureRoot] });
    const batch = await collectImport(importer, discovery);

    expect(discovery.present).toBe(true);
    expect(discovery.confidence).toBe("experimental");
    expect(discovery.paths.length).toBe(1);
    expect(discovery.paths[0]?.endsWith("transcript_full.jsonl")).toBe(true);
    expect(batch.diagnostics?.some((item) => item.code === "antigravity_experimental")).toBe(true);

    const conversation = batch.conversations[0]!;
    expect(conversation).toMatchObject({
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      upstreamId: "11111111-1111-4111-8111-111111111111",
      title: "Summarize our RecallBase Antigravity importer design.",
      startedAt: "2026-11-26T07:22:46.000Z",
      updatedAt: "2026-11-26T07:22:51.000Z",
      rawEvidence: [],
      metadata: {
        format: "transcript-jsonl",
        transcriptFile: "transcript_full.jsonl",
        appDataDir: "antigravity",
        fixtureProvenance: "tests/fixtures/importers/antigravity"
      }
    });

    expect(conversation.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(conversation.messages[0]).toMatchObject({
      upstreamId: "step:1",
      text: "Summarize our RecallBase Antigravity importer design.\n[image]"
    });
    expect(conversation.messages[1]).toMatchObject({
      upstreamId: "step:6",
      modelId: "gemini-4-hydrogen-high",
      text: "RecallBase imports Antigravity user-visible prompts and planner responses while excluding tool logs and thinking."
    });

    const indexedText = conversation.messages.map((message) => message.text).join("\n");
    expect(indexedText).not.toContain("SYSTEM_INJECTION_SENTINEL");
    expect(indexedText).not.toContain("USER_MEDIA_PATH_SENTINEL");
    expect(indexedText).not.toContain("PRIVATE_CHAIN_OF_THOUGHT_SENTINEL");
    expect(indexedText).not.toContain("SECOND_PRIVATE_THINKING_SENTINEL");
    expect(indexedText).not.toContain("SECRET_TOOL_ARGUMENT_SENTINEL");
    expect(indexedText).not.toContain("SECRET_TOOL_OUTPUT_SENTINEL");
    expect(indexedText).not.toContain("INTERNAL_API_ERROR_SENTINEL");
    expect(indexedText).not.toContain("COMPACTION_CHECKPOINT_SENTINEL");
    expect(indexedText).not.toContain("<USER_REQUEST>");
    expect(indexedText).not.toContain("<ADDITIONAL_METADATA>");
    expect(indexedText).not.toContain("<USER_SETTINGS_CHANGE>");

    const local = new LocalDatabase();
    local.importBatch(batch);
    expect(local.search("Antigravity user-visible prompts")[0]).toMatchObject({ sourceId: "antigravity" });
    expect(local.search("SECRET_TOOL_OUTPUT_SENTINEL")).toEqual([]);
  });

  test("enriches metadata from conversation_summaries.db and excludes subagent transcripts", async () => {
    const appDir = await makeTempDir("recallbase-antigravity-db-");
    const mainId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const subagentByParentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const subagentByDepthId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const subagentByTableId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    await writeTranscript(appDir, mainId, "transcript_full.jsonl", [
      userStep(0, "2026-11-26T08:00:00Z", "Implement local history indexing"),
      plannerStep(1, "2026-11-26T08:00:05Z", "Added indexing support.", "gemini-4-neon-high")
    ]);
    await writeTranscript(appDir, subagentByParentId, "transcript_full.jsonl", [
      userStep(0, "2026-11-26T08:00:01Z", "SUBAGENT_PARENT_SENTINEL")
    ]);
    await writeTranscript(appDir, subagentByDepthId, "transcript_full.jsonl", [
      userStep(0, "2026-11-26T08:00:02Z", "SUBAGENT_DEPTH_SENTINEL")
    ]);
    await writeTranscript(appDir, subagentByTableId, "transcript_full.jsonl", [
      userStep(0, "2026-11-26T08:00:03Z", "SUBAGENT_TABLE_SENTINEL")
    ]);

    const db = new Database(join(appDir, "conversation_summaries.db"));
    try {
      db.run("PRAGMA journal_mode = WAL");
      db.run(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          last_modified_time DATETIME NOT NULL,
          workspace_uris TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          app_data_dir TEXT NOT NULL DEFAULT ''
        )
      `);
      db.run(`
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        )
      `);
      db.run(`
        CREATE TABLE conversations_fts (
          conversation_id TEXT,
          archived INTEGER
        )
      `);

      db.run(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          mainId,
          "Antigravity Local Indexing",
          "2026-11-26 08:01:00.000000+00:00",
          JSON.stringify(["file:///workspace/sanitized/recallbase"]),
          "default-cli-project",
          "",
          0,
          "antigravity-cli"
        ]
      );
      db.run(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [subagentByParentId, "Subagent A", "0001-01-01 00:00:00+00:00", "[]", "", mainId, 0, "antigravity-cli"]
      );
      db.run(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [subagentByDepthId, "Subagent B", "0001-01-01 00:00:00+00:00", "[]", "", "", 1, "antigravity-cli"]
      );
      db.run(`INSERT INTO conversation_parents VALUES (?, ?)`, [subagentByTableId, mainId]);
      db.run(`INSERT INTO conversations_fts VALUES (?, ?)`, [mainId, 1]);
    } finally {
      db.close();
    }

    const importer = createAntigravityImporter();
    const discovery = await importer.discover({ roots: [appDir] });
    const batch = await collectImport(importer, discovery);

    expect(batch.conversations.map((conversation) => conversation.upstreamId)).toEqual([mainId]);
    expect(batch.conversations[0]).toMatchObject({
      title: "Antigravity Local Indexing",
      startedAt: "2026-11-26T08:00:00.000Z",
      updatedAt: "2026-11-26T08:01:00.000Z",
      metadata: {
        appDataDir: "antigravity-cli",
        workspaceDirectory: "/workspace/sanitized/recallbase",
        projectId: "default-cli-project",
        archived: true
      }
    });
    expect(batch.diagnostics?.some((item) => item.code === "antigravity_subagents_skipped")).toBe(true);
  });

  test("prefers transcript_full.jsonl over transcript.jsonl and falls back when full is absent", async () => {
    const appDir = await makeTempDir("recallbase-antigravity-fallback-");
    const bothId = "11111111-2222-4333-8444-555555555555";
    const compactOnlyId = "66666666-7777-4888-8999-aaaaaaaaaaaa";

    await writeTranscript(appDir, bothId, "transcript.jsonl", [
      userStep(0, "2026-11-26T09:00:00Z", "TRUNCATED_COMPACT_VERSION")
    ]);
    await writeTranscript(appDir, bothId, "transcript_full.jsonl", [
      userStep(0, "2026-11-26T09:00:00Z", "COMPLETE_FULL_VERSION")
    ]);
    await writeTranscript(appDir, compactOnlyId, "transcript.jsonl", [
      userStep(0, "2026-11-26T09:05:00Z", "COMPACT_FALLBACK_MESSAGE")
    ]);

    const importer = createAntigravityImporter();
    const discovery = await importer.discover({ roots: [appDir] });
    const batch = await collectImport(importer, discovery);

    expect(discovery.paths.length).toBe(2);
    const byId = new Map(batch.conversations.map((conversation) => [conversation.upstreamId, conversation]));
    expect(byId.get(bothId)?.messages[0]?.text).toBe("COMPLETE_FULL_VERSION");
    expect(byId.get(bothId)?.metadata?.transcriptFile).toBe("transcript_full.jsonl");
    expect(byId.get(compactOnlyId)?.messages[0]?.text).toBe("COMPACT_FALLBACK_MESSAGE");
    expect(byId.get(compactOnlyId)?.metadata?.transcriptFile).toBe("transcript.jsonl");
  });

  test("honors ANTIGRAVITY_HOME and streams one conversation per batch", async () => {
    const appDir = await makeTempDir("recallbase-antigravity-env-");
    process.env.ANTIGRAVITY_HOME = appDir;

    await writeTranscript(appDir, "conv-a", "transcript_full.jsonl", [
      userStep(0, "2026-11-26T10:00:00Z", "First session")
    ]);
    await writeTranscript(appDir, "conv-b", "transcript_full.jsonl", [
      userStep(0, "2026-11-26T10:05:00Z", "Second session")
    ]);

    const importer = createAntigravityImporter();
    const discovery = await importer.discover();
    expect(discovery.present).toBe(true);
    expect(discovery.paths.length).toBe(2);

    const sizes: number[] = [];
    for await (const batch of importer.importBatchesFromPaths!(discovery.paths, { discovery })) {
      sizes.push(batch.conversations.length);
    }
    expect(sizes).toEqual([1, 1]);
  });

  test("tolerates trailing incomplete records, reports interior corruption, and degrades cleanly on unreadable summaries DB", async () => {
    const appDir = await makeTempDir("recallbase-antigravity-resilient-");
    await writeFile(join(appDir, "conversation_summaries.db"), "not-a-sqlite-database");
    await writeTranscript(appDir, "conv-resilient", "transcript_full.jsonl", [
      userStep(0, "2026-11-26T11:00:00Z", "Before corruption"),
      "{not-valid-json",
      plannerStep(2, "2026-11-26T11:00:05Z", "After corruption", "gemini-4-neon-high"),
      '{"step_index":3,"type":"USER_INPUT","content":"truncated'
    ]);

    const importer = createAntigravityImporter();
    const discovery = await importer.discover({ roots: [appDir] });
    const batch = await collectImport(importer, discovery);

    expect(batch.conversations[0]?.messages.map((message) => message.text)).toEqual([
      "Before corruption",
      "After corruption"
    ]);
    expect(batch.diagnostics?.some((item) => item.code === "antigravity_summaries_unreadable")).toBe(true);
    expect(batch.diagnostics?.some((item) => item.code === "jsonl_malformed")).toBe(true);
    expect(batch.diagnostics?.some((item) => item.code === "antigravity_trailing_record_incomplete")).toBe(true);
  });

  test("incrementally imports appended messages without duplicates", async () => {
    const appDir = await makeTempDir("recallbase-antigravity-incremental-");
    const transcriptPath = await writeTranscript(appDir, "conv-inc", "transcript_full.jsonl", [
      userStep(0, "2026-11-26T12:00:00Z", "Initial question"),
      plannerStep(1, "2026-11-26T12:00:05Z", "Initial answer", "gemini-4-neon-high")
    ]);

    const db = new LocalDatabase();
    const importer = createAntigravityImporter();
    await importWithRegistry(db, [importer], { roots: [appDir], skipUnchanged: true });

    await appendFile(transcriptPath, `${userStep(2, "2026-11-26T12:01:00Z", "Followup incremental question")}\n`);
    const future = new Date(Date.now() + 2000);
    await utimes(transcriptPath, future, future);

    const second = await importWithRegistry(db, [importer], { roots: [appDir], skipUnchanged: true });
    const third = await importWithRegistry(db, [importer], { roots: [appDir], skipUnchanged: true });
    expect(second.totals.conversations).toBe(1);
    expect(third.totals).toMatchObject({ conversations: 0, messages: 0 });

    const conversationId = db.search("Followup incremental question")[0]?.id;
    expect(conversationId).toBeDefined();
    expect(db.open(conversationId!)?.messages.map((message) => message.text)).toEqual([
      "Initial question",
      "Initial answer",
      "Followup incremental question"
    ]);
  });

  test("extracts user-visible text cleanly for both wrapped and plain prompts", () => {
    expect(
      extractUserVisibleText("<USER_REQUEST>\nhi there\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>")
    ).toBe("hi there");
    expect(extractUserVisibleText("plain prompt\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>")).toBe("plain prompt");
    expect(extractUserVisibleText("<USER_REQUEST>\n\n</USER_REQUEST>")).toBeUndefined();
  });
});

async function collectImport(importer: SourceImporter, discovery: SourceDiscoveryResult): Promise<ImportBatchInput> {
  const conversations: ImportBatchInput["conversations"] = [];
  const diagnostics: NonNullable<ImportBatchInput["diagnostics"]> = [];
  let batchMeta: Pick<ImportBatchInput, "sourceId" | "sourceLabel" | "confidence" | "confidenceReason" | "schemaFingerprint"> = {
    sourceId: importer.id,
    sourceLabel: importer.label,
    confidence: discovery.confidence,
    confidenceReason: discovery.confidenceReason
  };
  if (discovery.schemaFingerprint !== undefined) batchMeta.schemaFingerprint = discovery.schemaFingerprint;

  for await (const batch of importer.importBatchesFromPaths!(discovery.paths, { discovery })) {
    batchMeta = {
      sourceId: batch.sourceId,
      sourceLabel: batch.sourceLabel,
      confidence: batch.confidence,
      confidenceReason: batch.confidenceReason,
      ...(batch.schemaFingerprint !== undefined ? { schemaFingerprint: batch.schemaFingerprint } : {})
    };
    conversations.push(...batch.conversations);
    if (batch.diagnostics) diagnostics.push(...batch.diagnostics);
  }

  return {
    ...batchMeta,
    conversations,
    diagnostics
  };
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeTranscript(
  appDir: string,
  conversationId: string,
  fileName: "transcript_full.jsonl" | "transcript.jsonl",
  lines: string[]
): Promise<string> {
  const logsDir = join(appDir, "brain", conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const filePath = join(logsDir, fileName);
  await writeFile(filePath, `${lines.join("\n")}\n`);
  return filePath;
}

function userStep(stepIndex: number, createdAt: string, prompt: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: createdAt,
    content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${createdAt}.\n</ADDITIONAL_METADATA>`
  });
}

function plannerStep(stepIndex: number, createdAt: string, content: string, model: string): string {
  return JSON.stringify({
    step_index: stepIndex,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: createdAt,
    model,
    content
  });
}
