import { Database } from "bun:sqlite";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ImportBatchInput, NormalizedConversationInput, NormalizedMessageInput } from "@recallbase/core";
import type { Diagnostic } from "@recallbase/contracts";
import { diagnostic } from "../common/diagnostics";
import {
  fileSchemaFingerprint,
  fileStem,
  pathExists,
  schemaFingerprint,
  sessionTitleFallback,
  titleFromMessageTexts,
  userHome
} from "../common/discovery";
import type { SourceDiscoveryResult, SourceImporter } from "../common/importer";
import { asArray, asIsoDate, asObject, asString, streamJsonl } from "../common/json";

const SOURCE_ID = "antigravity";
const SOURCE_LABEL = "Antigravity";
const FULL_TRANSCRIPT_FILE = "transcript_full.jsonl";
const COMPACT_TRANSCRIPT_FILE = "transcript.jsonl";
const SUMMARIES_DB_FILE = "conversation_summaries.db";
const DEFAULT_APP_DIRS = ["antigravity", "antigravity-cli", "antigravity-ide"] as const;
const CONFIDENCE_REASON =
  "Fixture coverage follows Antigravity's documented brain/<id>/.system_generated/logs transcript paths across CLI, Desktop, and IDE data roots with observed JSONL step records.";
const FIXTURE_PROVENANCE = "tests/fixtures/importers/antigravity";

interface AntigravitySummary {
  conversationId: string;
  title?: string;
  lastModifiedTime?: string;
  workspaceDirectory?: string;
  projectId?: string;
  appDataDir?: string;
  archived?: boolean;
  isSubagent: boolean;
}

interface TranscriptTarget {
  path: string;
  conversationId: string;
  transcriptFile: string;
  appDataDir?: string;
  surfaceName?: string;
}

export function createAntigravityImporter(): SourceImporter {
  return {
    id: SOURCE_ID,
    label: SOURCE_LABEL,
    async discover(options = {}) {
      const roots = options.roots ?? defaultDataRoots();
      const paths = await discoverTranscriptPaths(roots, Boolean(options.roots));
      const diagnostics: Diagnostic[] = [];
      if (paths.length > 0) {
        diagnostics.push(
          diagnostic(
            SOURCE_ID,
            "info",
            "antigravity_experimental",
            "Antigravity import is experimental because Antigravity documents the transcript paths while the internal JSONL step schema is observed from local builds."
          )
        );
      }
      const result: SourceDiscoveryResult = {
        id: SOURCE_ID,
        label: SOURCE_LABEL,
        paths,
        present: paths.length > 0,
        confidence: "experimental",
        confidenceReason: CONFIDENCE_REASON,
        diagnostics,
        fixtureProvenance: FIXTURE_PROVENANCE
      };
      if (paths.length > 0) result.schemaFingerprint = await fileSchemaFingerprint(paths);
      return result;
    },
    importBatchesFromPaths(paths, options) {
      return importAntigravityBatches(paths, options?.discovery);
    }
  };
}

function defaultDataRoots(): string[] {
  const configuredHome = process.env.ANTIGRAVITY_HOME?.trim();
  if (configuredHome) return [configuredHome];
  return DEFAULT_APP_DIRS.map((dir) => userHome(".gemini", dir));
}

async function discoverTranscriptPaths(roots: string[], explicitRoots: boolean): Promise<string[]> {
  const byConversationDir = new Map<string, string>();
  const directFiles = new Set<string>();
  const seen = new Set<string>();

  async function recordTranscript(filePath: string): Promise<void> {
    const fileName = basename(filePath);
    if (fileName !== FULL_TRANSCRIPT_FILE && fileName !== COMPACT_TRANSCRIPT_FILE) return;
    if (isStandardTranscriptPath(filePath)) {
      const logsDir = dirname(filePath);
      const existing = byConversationDir.get(logsDir);
      if (!existing || (basename(existing) === COMPACT_TRANSCRIPT_FILE && fileName === FULL_TRANSCRIPT_FILE)) {
        byConversationDir.set(logsDir, filePath);
      }
      return;
    }
    if (explicitRoots && (await looksLikeAntigravityTranscript(filePath))) {
      directFiles.add(filePath);
    }
  }

  async function scanDefaultRoot(root: string): Promise<void> {
    const brainDir = join(resolve(root), "brain");
    let entries;
    try {
      entries = await readdir(brainDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const logsDir = join(brainDir, entry.name, ".system_generated", "logs");
      const fullPath = join(logsDir, FULL_TRANSCRIPT_FILE);
      if (await pathExists(fullPath)) {
        byConversationDir.set(logsDir, fullPath);
        continue;
      }
      const compactPath = join(logsDir, COMPACT_TRANSCRIPT_FILE);
      if (await pathExists(compactPath)) {
        byConversationDir.set(logsDir, compactPath);
      }
    }
  }

  async function visitExplicit(input: string, depth: number): Promise<void> {
    if (depth > 7) return;
    const fullPath = resolve(input);
    if (seen.has(fullPath)) return;
    seen.add(fullPath);

    let info;
    try {
      info = await lstat(fullPath);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) {
      await recordTranscript(fullPath);
      return;
    }
    if (!info.isDirectory()) return;

    let entries;
    try {
      entries = await readdir(fullPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name === "node_modules" || entry.name === ".git") continue;
      await visitExplicit(join(fullPath, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (explicitRoots) await visitExplicit(root, 0);
    else await scanDefaultRoot(root);
  }

  return [...new Set([...byConversationDir.values(), ...directFiles])].sort();
}

function isStandardTranscriptPath(filePath: string): boolean {
  const fileName = basename(filePath);
  if (fileName !== FULL_TRANSCRIPT_FILE && fileName !== COMPACT_TRANSCRIPT_FILE) return false;
  const logsDir = dirname(filePath);
  const sysGenDir = dirname(logsDir);
  const convDir = dirname(sysGenDir);
  const brainDir = dirname(convDir);
  return basename(logsDir) === "logs" && basename(sysGenDir) === ".system_generated" && basename(brainDir) === "brain";
}

function parseTranscriptTarget(filePath: string): TranscriptTarget {
  const transcriptFile = basename(filePath);
  if (isStandardTranscriptPath(filePath)) {
    const convDir = dirname(dirname(dirname(filePath)));
    const appDataDir = dirname(dirname(convDir));
    return {
      path: filePath,
      conversationId: basename(convDir),
      transcriptFile,
      appDataDir,
      surfaceName: basename(appDataDir)
    };
  }
  return {
    path: filePath,
    conversationId: fileStem(filePath),
    transcriptFile
  };
}

async function looksLikeAntigravityTranscript(filePath: string): Promise<boolean> {
  let file;
  try {
    file = await open(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const sample = buffer.subarray(0, bytesRead).toString("utf8");
    const hasStepIndex = /"step_index"\s*:\s*\d+/.test(sample);
    const hasKnownType = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE|GENERIC|CHECKPOINT|ERROR_MESSAGE)"/.test(sample);
    return hasStepIndex && hasKnownType;
  } catch {
    return false;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

async function* importAntigravityBatches(
  paths: string[],
  discovery?: SourceDiscoveryResult
): AsyncIterable<ImportBatchInput> {
  const targets = deduplicateTargets(paths.map(parseTranscriptTarget));
  const summaryCache = new Map<string, { summaries: Map<string, AntigravitySummary>; warning?: Diagnostic }>();
  let includeDiscoveryDiagnostics = true;
  let subagentsSkipped = 0;
  let emptySessions = 0;
  const reportedDbWarnings = new Set<string>();

  for (const target of targets) {
    const diagnostics: Diagnostic[] = includeDiscoveryDiagnostics ? [...(discovery?.diagnostics ?? [])] : [];
    includeDiscoveryDiagnostics = false;

    let summary: AntigravitySummary | undefined;
    if (target.appDataDir) {
      let cached = summaryCache.get(target.appDataDir);
      if (!cached) {
        cached = await loadSummaries(target.appDataDir);
        summaryCache.set(target.appDataDir, cached);
      }
      if (cached.warning && !reportedDbWarnings.has(target.appDataDir)) {
        reportedDbWarnings.add(target.appDataDir);
        diagnostics.push(cached.warning);
      }
      summary = cached.summaries.get(target.conversationId);
    }

    if (summary?.isSubagent) {
      subagentsSkipped += 1;
      if (diagnostics.length > 0) {
        yield emptyBatch(diagnostics, discovery);
      }
      continue;
    }

    const parsed = await parseTranscript(target, summary, diagnostics);
    if (!parsed.conversation) {
      if (!parsed.unreadable) emptySessions += 1;
      if (diagnostics.length > 0) {
        yield emptyBatch(diagnostics, discovery);
      }
      continue;
    }

    const batch: ImportBatchInput = {
      sourceId: SOURCE_ID,
      sourceLabel: SOURCE_LABEL,
      conversations: [parsed.conversation],
      diagnostics,
      schemaFingerprint: discovery?.schemaFingerprint ?? parsed.fingerprint,
      confidence: "experimental",
      confidenceReason: CONFIDENCE_REASON
    };
    yield batch;
  }

  const trailingDiagnostics: Diagnostic[] = includeDiscoveryDiagnostics ? [...(discovery?.diagnostics ?? [])] : [];
  if (subagentsSkipped > 0) {
    trailingDiagnostics.push(
      diagnostic(
        SOURCE_ID,
        "info",
        "antigravity_subagents_skipped",
        `Skipped ${subagentsSkipped} Antigravity subagent transcripts.`
      )
    );
  }
  if (emptySessions > 0) {
    trailingDiagnostics.push(
      diagnostic(
        SOURCE_ID,
        "info",
        "antigravity_no_messages",
        `Skipped ${emptySessions} Antigravity transcripts with no importable user or assistant text.`
      )
    );
  }
  if (trailingDiagnostics.length > 0) {
    yield emptyBatch(trailingDiagnostics, discovery);
  }
}

function deduplicateTargets(targets: TranscriptTarget[]): TranscriptTarget[] {
  const byKey = new Map<string, TranscriptTarget>();
  for (const target of targets) {
    const key = target.appDataDir ? `${target.appDataDir}\0${target.conversationId}` : target.path;
    const existing = byKey.get(key);
    if (!existing || (existing.transcriptFile === COMPACT_TRANSCRIPT_FILE && target.transcriptFile === FULL_TRANSCRIPT_FILE)) {
      byKey.set(key, target);
    }
  }
  return [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function emptyBatch(diagnostics: Diagnostic[], discovery?: SourceDiscoveryResult): ImportBatchInput {
  const batch: ImportBatchInput = {
    sourceId: SOURCE_ID,
    sourceLabel: SOURCE_LABEL,
    conversations: [],
    diagnostics,
    confidence: "experimental",
    confidenceReason: CONFIDENCE_REASON
  };
  if (discovery?.schemaFingerprint !== undefined) batch.schemaFingerprint = discovery.schemaFingerprint;
  return batch;
}

async function loadSummaries(
  appDataDir: string
): Promise<{ summaries: Map<string, AntigravitySummary>; warning?: Diagnostic }> {
  const summaries = new Map<string, AntigravitySummary>();
  const dbPath = join(appDataDir, SUMMARIES_DB_FILE);
  if (!(await pathExists(dbPath))) return { summaries };

  let db: Database | undefined;
  try {
    db = openReadOnlySqlite(dbPath);
    const tables = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (row) => row.name
      )
    );

    const parentIds = new Set<string>();
    if (tables.has("conversation_parents")) {
      try {
        const rows = db.query("SELECT conversation_id FROM conversation_parents WHERE parent_id != ''").all() as Array<{
          conversation_id?: unknown;
        }>;
        for (const row of rows) {
          const id = asString(row.conversation_id);
          if (id) parentIds.add(id);
        }
      } catch {
        // Optional helper table; ignore schema drift.
      }
    }

    const archivedById = new Map<string, boolean>();
    if (tables.has("conversations_fts")) {
      try {
        const rows = db
          .query("SELECT conversation_id, MAX(archived) AS archived FROM conversations_fts GROUP BY conversation_id")
          .all() as Array<{ conversation_id?: unknown; archived?: unknown }>;
        for (const row of rows) {
          const id = asString(row.conversation_id);
          if (id) archivedById.set(id, Boolean(Number(row.archived)));
        }
      } catch {
        // Optional FTS table; ignore schema drift.
      }
    }

    if (tables.has("conversation_summaries")) {
      const columns = new Set(
        (db.query("PRAGMA table_info(conversation_summaries)").all() as Array<{ name: string }>).map((row) => row.name)
      );
      if (columns.has("conversation_id")) {
        const selectColumns = [
          "conversation_id",
          columns.has("title") ? "title" : "'' AS title",
          columns.has("last_modified_time") ? "last_modified_time" : "'' AS last_modified_time",
          columns.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
          columns.has("project_id") ? "project_id" : "'' AS project_id",
          columns.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
          columns.has("nesting_depth") ? "nesting_depth" : "0 AS nesting_depth",
          columns.has("app_data_dir") ? "app_data_dir" : "'' AS app_data_dir"
        ];
        const rows = db.query(`SELECT ${selectColumns.join(", ")} FROM conversation_summaries`).all() as Array<
          Record<string, unknown>
        >;
        for (const row of rows) {
          const conversationId = asString(row.conversation_id);
          if (!conversationId) continue;
          const parentConversationId = asString(row.parent_conversation_id);
          const nestingDepth = typeof row.nesting_depth === "number" ? row.nesting_depth : Number(row.nesting_depth ?? 0);
          const summary: AntigravitySummary = {
            conversationId,
            isSubagent: Boolean(parentConversationId) || (Number.isFinite(nestingDepth) && nestingDepth > 0) || parentIds.has(conversationId)
          };
          const title = asString(row.title)?.trim();
          if (title) summary.title = title;
          const lastModifiedTime = parseSummaryTimestamp(row.last_modified_time);
          if (lastModifiedTime) summary.lastModifiedTime = lastModifiedTime;
          const workspaceDirectory = firstWorkspaceDirectory(row.workspace_uris);
          if (workspaceDirectory) summary.workspaceDirectory = workspaceDirectory;
          const projectId = asString(row.project_id)?.trim();
          if (projectId) summary.projectId = projectId;
          const appDir = asString(row.app_data_dir)?.trim();
          if (appDir) summary.appDataDir = appDir;
          const archived = archivedById.get(conversationId);
          if (archived !== undefined) summary.archived = archived;
          summaries.set(conversationId, summary);
        }
      }
    }

    for (const id of parentIds) {
      if (!summaries.has(id)) {
        summaries.set(id, { conversationId: id, isSubagent: true });
      }
    }

    return { summaries };
  } catch (error) {
    return {
      summaries,
      warning: diagnostic(
        SOURCE_ID,
        "warning",
        "antigravity_summaries_unreadable",
        `Could not read Antigravity conversation summaries metadata: ${errorMessage(error)}; continuing with transcript-only import.`
      )
    };
  } finally {
    db?.close();
  }
}

async function parseTranscript(
  target: TranscriptTarget,
  summary: AntigravitySummary | undefined,
  diagnostics: Diagnostic[]
): Promise<{ conversation?: NormalizedConversationInput; fingerprint: string; unreadable: boolean }> {
  let fallbackTimestamp: string;
  try {
    const info = await stat(target.path);
    fallbackTimestamp = new Date(info.mtimeMs).toISOString();
  } catch (error) {
    diagnostics.push(
      diagnostic(
        SOURCE_ID,
        "error",
        "antigravity_transcript_unreadable",
        `Could not read Antigravity transcript: ${errorMessage(error)}.`
      )
    );
    return { fingerprint: schemaFingerprint([]), unreadable: true };
  }

  const messages: NormalizedMessageInput[] = [];
  const shapes: unknown[] = [];

  try {
    const streamDiagnostics = await streamJsonl(
      target.path,
      SOURCE_ID,
      (record) => {
        if (shapes.length < 16) shapes.push(recordShape(record.value));
        const normalized = normalizeRecord(record.value, record.line, fallbackTimestamp);
        if (normalized) messages.push(normalized);
      },
      {
        trailingIncompleteCode: "antigravity_trailing_record_incomplete",
        trailingIncompleteMessage:
          "Skipped an incomplete trailing Antigravity transcript record while preserving complete earlier messages."
      }
    );
    diagnostics.push(...streamDiagnostics);
  } catch (error) {
    diagnostics.push(
      diagnostic(
        SOURCE_ID,
        "error",
        "antigravity_transcript_unreadable",
        `Could not stream Antigravity transcript: ${errorMessage(error)}.`
      )
    );
    return { fingerprint: schemaFingerprint(shapes), unreadable: true };
  }

  const deduped = dedupeMessages(messages);
  if (deduped.length === 0) {
    return { fingerprint: schemaFingerprint(shapes), unreadable: false };
  }

  const startedAt = deduped[0]!.createdAt;
  const lastMessageAt = deduped[deduped.length - 1]!.createdAt;
  const updatedAt = maxIsoTimestamp(lastMessageAt, summary?.lastModifiedTime);
  const firstUser = stripMediaPlaceholderLines(deduped.find((message) => message.role === "user")?.text);
  const firstAssistant = deduped.find((message) => message.role === "assistant")?.text;
  const title =
    summary?.title ??
    titleFromMessageTexts([firstUser], [firstAssistant], sessionTitleFallback(SOURCE_LABEL, target.conversationId));

  const metadata: Record<string, unknown> = {
    format: "transcript-jsonl",
    transcriptFile: target.transcriptFile,
    fixtureProvenance: FIXTURE_PROVENANCE
  };
  const appDirName = summary?.appDataDir ?? target.surfaceName;
  if (appDirName) metadata.appDataDir = appDirName;
  if (summary?.workspaceDirectory) metadata.workspaceDirectory = summary.workspaceDirectory;
  if (summary?.projectId) metadata.projectId = summary.projectId;
  if (summary?.archived !== undefined) metadata.archived = summary.archived;

  return {
    conversation: {
      sourceId: SOURCE_ID,
      sourceLabel: SOURCE_LABEL,
      upstreamId: target.conversationId,
      title,
      startedAt,
      updatedAt,
      messages: deduped,
      rawEvidence: [],
      metadata
    },
    fingerprint: schemaFingerprint(shapes),
    unreadable: false
  };
}

function normalizeRecord(
  record: Record<string, unknown>,
  line: number,
  fallbackTimestamp: string
): NormalizedMessageInput | undefined {
  const type = asString(record.type);
  if (type !== "USER_INPUT" && type !== "PLANNER_RESPONSE") return undefined;

  const stepIndex = typeof record.step_index === "number" && Number.isFinite(record.step_index) ? record.step_index : undefined;
  const upstreamId = stepIndex !== undefined ? `step:${stepIndex}` : `line:${line}`;
  const createdAt = asIsoDate(record.created_at, fallbackTimestamp);

  if (type === "USER_INPUT") {
    const parts: string[] = [];
    const text = extractUserVisibleText(record.content);
    if (text) parts.push(text);
    const mediaPlaceholders = extractMediaPlaceholders(record.media);
    if (mediaPlaceholders.length > 0) parts.push(...mediaPlaceholders);
    const combined = parts.join("\n").trim();
    if (!combined) return undefined;
    return {
      upstreamId,
      role: "user",
      createdAt,
      text: combined
    };
  }

  // PLANNER_RESPONSE: import only user-visible text; exclude thinking, tool_calls, and token usage.
  const assistantText = asString(record.content)?.trim();
  if (!assistantText) return undefined;
  const message: NormalizedMessageInput = {
    upstreamId,
    role: "assistant",
    createdAt,
    text: assistantText
  };
  const modelId = asString(record.model)?.trim();
  if (modelId) message.modelId = modelId;
  return message;
}

export function extractUserVisibleText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  // Antigravity wraps user prompts in <USER_REQUEST>...</USER_REQUEST>, optionally followed by
  // <ADDITIONAL_METADATA>...</ADDITIONAL_METADATA> and <USER_SETTINGS_CHANGE>...</USER_SETTINGS_CHANGE>.
  const wrapped = /^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*)?$/.exec(
    trimmed
  );
  if (wrapped) {
    return wrapped[1]?.trim() || undefined;
  }

  const cleaned = trimmed
    .replace(/\s*<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/\s*<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  return cleaned || undefined;
}

function extractMediaPlaceholders(value: unknown): string[] {
  const placeholders: string[] = [];
  for (const item of asArray(value)) {
    const media = asObject(item);
    if (!media) continue;
    const mime = asString(media.mime_type)?.toLowerCase() ?? "";
    if (mime.startsWith("image/")) placeholders.push("[image]");
    else if (mime.startsWith("audio/")) placeholders.push("[audio]");
    else if (mime.startsWith("video/")) placeholders.push("[video]");
    else placeholders.push("[file]");
  }
  return placeholders;
}

function stripMediaPlaceholderLines(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const stripped = text
    .split(/\r?\n/)
    .filter((line) => !/^\[(image|audio|video|file)\]$/.test(line.trim()))
    .join("\n")
    .trim();
  return stripped || text;
}

function firstWorkspaceDirectory(workspaceUrisValue: unknown): string | undefined {
  const raw = asString(workspaceUrisValue);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    for (const entry of asArray(parsed)) {
      const uri = asString(entry)?.trim();
      if (!uri) continue;
      if (uri.startsWith("file://")) {
        try {
          return fileURLToPath(uri);
        } catch {
          try {
            return decodeURIComponent(new URL(uri).pathname);
          } catch {
            continue;
          }
        }
      }
      return uri;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseSummaryTimestamp(value: unknown): string | undefined {
  const raw = asString(value)?.trim();
  if (!raw) return undefined;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.valueOf()) || parsed.getUTCFullYear() < 1970) return undefined;
  return parsed.toISOString();
}

function maxIsoTimestamp(a: string, b?: string): string {
  if (!b) return a;
  const timeA = Date.parse(a);
  const timeB = Date.parse(b);
  if (!Number.isFinite(timeB)) return a;
  if (!Number.isFinite(timeA)) return b;
  return timeB > timeA ? b : a;
}

function dedupeMessages(messages: NormalizedMessageInput[]): NormalizedMessageInput[] {
  const seen = new Set<string>();
  return messages.filter((message) => {
    const key = `${message.role}\u001f${message.createdAt}\u001f${message.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function recordShape(record: Record<string, unknown>): unknown {
  const shape: Record<string, unknown> = { keys: Object.keys(record).sort() };
  const type = asString(record.type);
  if (type) shape.type = type;
  const source = asString(record.source);
  if (source) shape.source = source;
  return shape;
}

function openReadOnlySqlite(dbPath: string): Database {
  let primary: Database | undefined;
  try {
    primary = new Database(dbPath, { readonly: true });
    primary.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return primary;
  } catch {
    primary?.close();
    // WAL-mode databases whose -shm/-wal sidecars were cleaned up on exit fail standard
    // read-only open with SQLITE_CANTOPEN; retry in immutable read-only mode without writing.
    const immutableUri = `${pathToFileURL(dbPath).toString()}?mode=ro&immutable=1`;
    const fallback = new Database(immutableUri, { readonly: true });
    try {
      fallback.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return fallback;
    } catch (error) {
      fallback.close();
      throw error;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
