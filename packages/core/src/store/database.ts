import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  conversationUri,
  type BackupResult,
  type ConversationDetail,
  type ConversationRef,
  type Diagnostic,
  type SearchResultItem,
  type SourceStatus
} from "@recallbase/contracts";
import type { ImportBatchInput, NormalizedConversationInput, NormalizedMessageInput, RawEvidenceInput } from "../batch/conversation";
import { makeSnippet, normalizeSearchLimit, normalizeSearchText, queryTerms, toFtsQuery } from "../search/search";
import { localDateString, localDayRangeUtc } from "../time/local-date";
import { stableId } from "./identity";
import { migrate } from "./migrations";
import { normalizeRawEvidence } from "./raw-evidence";

interface ConversationRow {
  id: string;
  source_id: string;
  source_label: string;
  title: string;
  started_at: string;
  updated_at: string;
  message_count: number;
  raw_evidence_refs_json: string;
}

interface RawEvidenceRow {
  id: string;
  source_id: string;
  uri: string;
  content_hash: string;
  content: string;
  metadata_json: string;
  created_at: string;
}

interface MessageRow {
  id: string;
  role: ConversationDetail["messages"][number]["role"];
  created_at: string;
  updated_at: string | null;
  text: string;
  thinking: string | null;
  model_id: string | null;
  upstream_ids_json: string;
  attachments_json: string;
  citations_json: string;
  media_json: string;
  raw_evidence_id: string | null;
}

type SearchRow = ConversationRow & {
  message_id: string;
  score: number;
  message_text: string;
  message_thinking: string | null;
};

interface SourceStatusRow {
  id: string;
  label: string;
  health: SourceStatus["health"];
  confidence: SourceStatus["confidence"];
  confidence_reason: string;
  last_import_at: string | null;
  conversations: number;
  messages: number;
  raw_evidence: number;
  cursor: string | null;
  schema_fingerprint: string | null;
  source_version: string | null;
}

interface DiagnosticRow {
  id?: string;
  source_id: string | null;
  severity: Diagnostic["severity"];
  code: string;
  message: string;
  evidence_ref: string | null;
}

export interface LocalBackup {
  format: "recallbase.local-backup";
  schemaVersion: 1;
  exportedAt: string;
  sources: SourceStatus[];
  conversations: Array<ConversationDetail & { metadata: Record<string, unknown> }>;
  rawEvidence: RawEvidenceRow[];
  diagnostics: Diagnostic[];
}

export interface ImportBatchResult {
  conversations: number;
  messages: number;
  rawEvidence: number;
  diagnostics: number;
}

const PENDING_BROWSER_SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_BROWSER_SNAPSHOT_GROUPS = 4;
const MAX_PENDING_BROWSER_SNAPSHOT_BYTES = 24 * 1024 * 1024;
const BROWSER_SNAPSHOT_REVISION_PATTERN = /^[a-z0-9]{1,32}$/;

export class LocalDatabase {
  readonly db: Database;

  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  // Each native request carries one durable part. Publish the replacement and
  // its search index together only when every part of that revision is present.
  importBrowserSnapshot(
    batch: ImportBatchInput,
    snapshot: { count: number; revision: string },
    options?: { nowMs?: number }
  ): ImportBatchResult {
    const item = batch.conversations[0];
    const source = batch.sourceId;
    if (!item?.upstreamId || item.sourceId !== source || !source.startsWith("browser-extension-") ||
        batch.scope !== "conversations" || batch.conversations.length !== 1 ||
        item.messages.length === 0 || hasNonInfoDiagnostics(batch)) {
      throw new Error("Invalid browser snapshot batch.");
    }
    const upstreamId = item.upstreamId;
    const match = /^(.+)#part:([1-9][0-9]*)$/.exec(upstreamId);
    const base = match?.[1] ?? upstreamId;
    const part = Number(match?.[2] ?? 1);
    const { count, revision } = snapshot;
    if (typeof revision !== "string" || !BROWSER_SNAPSHOT_REVISION_PATTERN.test(revision) ||
        !Number.isInteger(count) || count < 1 || count > 32 || part > count || Boolean(match) !== (count > 1)) {
      throw new Error("Invalid browser snapshot size.");
    }
    return this.db.transaction(() => {
      const importedAt = new Date().toISOString();
      const nowMs = options?.nowMs ?? Date.now();
      const receipt: ImportBatchResult = {
        conversations: 1,
        messages: item.messages.length,
        rawEvidence: 0,
        diagnostics: (batch.diagnostics?.length ?? 0) + (item.diagnostics?.length ?? 0)
      };
      const signature = metadataString(item.metadata, "captureSignature");
      if (signature) {
        const published = this.db.query(
          "SELECT title FROM conversations WHERE source_id = ? AND upstream_id = ? AND json_extract(metadata_json, '$.captureSignature') = ?"
        ).get(source, upstreamId, signature) as { title: string } | null;
        // A local title override keeps the original content signature.
        if (published) {
          if (published.title === item.title) return receipt;
          const itemWithDigest = item.rawEvidence.length === 0
            ? { ...item, metadata: { ...item.metadata, browserMessagesDigest: computeBrowserMessagesDigest(item.messages) } }
            : item;
          return this.importBatch({ ...batch, conversations: [itemWithDigest] });
        }
      }
      if (count > 1) {
        this.db.query("DELETE FROM pending_browser_parts WHERE staged_at < ?")
          .run(nowMs - PENDING_BROWSER_SNAPSHOT_TTL_MS);
        this.db.query("DELETE FROM pending_browser_parts WHERE source_id = ? AND base_id = ? AND revision = ? AND part_count != ?")
          .run(source, base, revision, count);
        this.db.query(
          "INSERT OR REPLACE INTO pending_browser_parts (source_id, base_id, revision, part_count, part, staged_at, content) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(source, base, revision, count, part, nowMs, JSON.stringify(item));
        this.prunePendingBrowserSnapshots(source, base, revision);
        const pending = this.db.query(
          "SELECT count(*) AS n FROM pending_browser_parts WHERE source_id = ? AND base_id = ? AND revision = ? AND part_count = ?"
        ).get(source, base, revision, count) as { n: number };
        if (pending.n !== count) return receipt;
        let expectedPart = 1;
        for (const row of this.db.query(
          "SELECT content FROM pending_browser_parts WHERE source_id = ? AND base_id = ? AND revision = ? AND part_count = ? ORDER BY part"
        ).iterate(source, base, revision, count) as Iterable<{ content: string }>) {
          const saved = JSON.parse(row.content) as NormalizedConversationInput;
          if (saved.sourceId !== source || saved.upstreamId !== base + "#part:" + expectedPart || saved.messages.length === 0) {
            throw new Error("Invalid pending browser snapshot.");
          }
          expectedPart++;
          if (!this.refreshUnchangedBrowserPart(saved)) {
            this.upsertConversation(saved, importedAt, false);
          }
        }
        if (expectedPart !== count + 1) {
          throw new Error("Invalid pending browser snapshot.");
        }
      } else {
        const singleItem: NormalizedConversationInput = {
          ...item,
          ...(item.metadata ? { metadata: { ...item.metadata } } : {})
        };
        if (!this.refreshUnchangedBrowserPart(singleItem)) {
          this.upsertConversation(singleItem, importedAt, false);
        }
      }

      const obsoleteIds = new Set<string>();
      const prefix = base + "#part:";
      const old = this.db.query(
        "SELECT id, upstream_id FROM conversations WHERE source_id = ? AND upstream_id >= ? AND upstream_id < ?"
      ).all(source, prefix, prefix + ":") as Array<{ id: string; upstream_id: string }>;
      for (const row of old) {
        const suffix = row.upstream_id.slice(prefix.length);
        if (/^[1-9][0-9]*$/.test(suffix) && (count === 1 || Number(suffix) > count)) {
          obsoleteIds.add(row.id);
        }
      }
      if (count > 1) {
        const baseAliases = upstreamIdentityAliases({ ...item, upstreamId: base });
        if (baseAliases.length > 0) {
          const placeholders = baseAliases.map(() => "?").join(", ");
          for (const row of this.db.query(
            `SELECT id FROM conversations WHERE source_id = ? AND upstream_id IN (${placeholders})`
          ).all(source, ...baseAliases) as Array<{ id: string }>) {
            obsoleteIds.add(row.id);
          }
        }
      }
      this.deleteConversationIds([...obsoleteIds]);
      if (count > 1) {
        this.db.query("DELETE FROM pending_browser_parts WHERE source_id = ? AND base_id = ? AND revision = ?")
          .run(source, base, revision);
      }
      this.finalizeBatchSourceStatus(batch, importedAt, false);
      return receipt;
    }).immediate();
  }

  private prunePendingBrowserSnapshots(keepSource: string, keepBase: string, keepRevision: string): void {
    const groups = this.db.query(
      `SELECT source_id, base_id, revision, MAX(staged_at) AS latest_staged_at,
              SUM(LENGTH(CAST(content AS BLOB))) AS bytes
       FROM pending_browser_parts
       GROUP BY source_id, base_id, revision
       ORDER BY latest_staged_at ASC`
    ).all() as Array<{ source_id: string; base_id: string; revision: string; latest_staged_at: number; bytes: number }>;
    let groupCount = groups.length;
    let totalBytes = groups.reduce((sum, group) => sum + Number(group.bytes ?? 0), 0);
    if (groupCount <= MAX_PENDING_BROWSER_SNAPSHOT_GROUPS && totalBytes <= MAX_PENDING_BROWSER_SNAPSHOT_BYTES) return;
    for (const group of groups) {
      if (groupCount <= MAX_PENDING_BROWSER_SNAPSHOT_GROUPS && totalBytes <= MAX_PENDING_BROWSER_SNAPSHOT_BYTES) break;
      if (group.source_id === keepSource && group.base_id === keepBase && group.revision === keepRevision) continue;
      this.db.query("DELETE FROM pending_browser_parts WHERE source_id = ? AND base_id = ? AND revision = ?")
        .run(group.source_id, group.base_id, group.revision);
      groupCount -= 1;
      totalBytes -= Number(group.bytes ?? 0);
    }
  }

  // Called only inside the publication transaction, after all parts arrived.
  // The revision changes for every sibling. Match the actual indexed content
  // independently, including message order, timestamps, and attachment metadata.
  private refreshUnchangedBrowserPart(part: NormalizedConversationInput): boolean {
    if (!part.upstreamId || part.rawEvidence.length) return false;
    const digest = computeBrowserMessagesDigest(part.messages);
    part.metadata = { ...part.metadata, browserMessagesDigest: digest };
    const result = this.db.query(
      `UPDATE conversations SET source_label = ?, started_at = ?, updated_at = ?, metadata_json = ?
       WHERE source_id = ? AND upstream_id = ? AND title = ? AND message_count = ?
         AND json_extract(metadata_json, '$.browserMessagesDigest') = ?`
    ).run(part.sourceLabel, part.startedAt, part.updatedAt, JSON.stringify(part.metadata),
      part.sourceId, part.upstreamId, part.title, part.messages.length, digest);
    return result.changes === 1;
  }

  importBatch(batch: ImportBatchInput): ImportBatchResult {
    const importedAt = new Date().toISOString();
    const mergeMessages = batch.scope === "partial" || hasErrorDiagnostics(batch);
    const fullSourceImport = !mergeMessages && (batch.scope ?? "full") === "full";
    const conversations = mergeBatchConversations(batch.conversations);
    const run = this.db.transaction(() => {
      let messageCount = 0;
      let rawCount = 0;

      if (fullSourceImport) {
        this.db.query("DELETE FROM pending_browser_parts WHERE source_id = ?").run(batch.sourceId);
        this.db.query("DELETE FROM parser_diagnostics WHERE source_id = ?").run(batch.sourceId);
        this.db
          .query(
            `UPDATE messages
             SET raw_evidence_id = NULL
             WHERE conversation_id IN (SELECT id FROM conversations WHERE source_id = ?)`
          )
          .run(batch.sourceId);
        this.db.query("UPDATE conversations SET raw_evidence_refs_json = '[]' WHERE source_id = ?").run(batch.sourceId);
        this.db.query("DELETE FROM raw_evidence WHERE source_id = ?").run(batch.sourceId);
      }

      const canonicalConversations = conversations.map((conversation) => {
        const existingId = this.findExistingConversationId(conversation);
        const id = existingId ?? conversationIdFor(conversation);
        const isExisting = existingId !== undefined || this.conversationExists(id);
        return { conversation, id, isExisting };
      });
      if (fullSourceImport) {
        this.deleteSourceConversationsExcept(batch.sourceId, canonicalConversations.map((item) => item.id));
      }

      const writtenIds = new Set<string>();
      for (const item of canonicalConversations) {
        const stats = this.upsertConversationWithResolution(
          item.conversation,
          item.id,
          item.isExisting || writtenIds.has(item.id),
          importedAt,
          mergeMessages
        );
        writtenIds.add(item.id);
        messageCount += stats.messageCount;
        rawCount += stats.rawCount;
      }

      this.finalizeBatchSourceStatus(batch, importedAt, fullSourceImport);

      return {
        conversations: conversations.length,
        messages: messageCount,
        rawEvidence: rawCount,
        diagnostics: (batch.diagnostics?.length ?? 0) + conversations.reduce((sum, item) => sum + (item.diagnostics?.length ?? 0), 0)
      };
    });

    return run();
  }

  private upsertConversation(
    conversation: NormalizedConversationInput,
    importedAt: string,
    mergeMessages: boolean
  ): { messageCount: number; rawCount: number } {
    const existingId = this.findExistingConversationId(conversation);
    const id = existingId ?? conversationIdFor(conversation);
    const isExisting = existingId !== undefined || this.conversationExists(id);
    return this.upsertConversationWithResolution(conversation, id, isExisting, importedAt, mergeMessages);
  }

  private upsertConversationWithResolution(
    inputConversation: NormalizedConversationInput,
    conversationId: string,
    isExisting: boolean,
    importedAt: string,
    mergeMessages: boolean
  ): { messageCount: number; rawCount: number } {
    let messageCount = 0;
    let rawCount = 0;
    const retainedRefs = new Set<string>();
    const retainedMessageRefs = new Map<string, string>();
    const conversation = mergeMessages && isExisting
      ? this.mergeWithExistingConversation(inputConversation, conversationId, retainedRefs, retainedMessageRefs)
      : inputConversation;
    this.deleteDuplicateConversations(conversation, conversationId);
    const rawIds = new Map<string, string>();

    for (const raw of conversation.rawEvidence) {
      const record = normalizeRawEvidence(raw);
      rawIds.set(raw.uri, record.id);
      this.db
        .query(
          `INSERT OR IGNORE INTO raw_evidence
           (id, source_id, uri, content_hash, content, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.sourceId,
          record.uri,
          record.contentHash,
          record.content,
          JSON.stringify(record.metadata ?? {}),
          importedAt
        );
      const changes = this.db.query("SELECT changes() AS count").get() as { count: number } | undefined;
      rawCount += changes?.count ?? 0;
    }

    this.db
      .query(
        `INSERT INTO conversations
         (id, source_id, source_label, upstream_id, title, started_at, updated_at, message_count, raw_evidence_refs_json, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_label = excluded.source_label,
           title = excluded.title,
           started_at = excluded.started_at,
           updated_at = excluded.updated_at,
           message_count = excluded.message_count,
           raw_evidence_refs_json = excluded.raw_evidence_refs_json,
           metadata_json = excluded.metadata_json,
           upstream_id = excluded.upstream_id`
      )
      .run(
        conversationId,
        conversation.sourceId,
        conversation.sourceLabel,
        conversation.upstreamId ?? null,
        conversation.title,
        conversation.startedAt,
        conversation.updatedAt,
        conversation.messages.length,
        JSON.stringify([...new Set([...retainedRefs, ...rawIds.values()])]),
        JSON.stringify(conversation.metadata ?? {})
      );

    if (isExisting) {
      this.db.query("DELETE FROM messages WHERE conversation_id = ?").run(conversationId);
      this.db.query("DELETE FROM conversation_fts WHERE conversation_id = ?").run(conversationId);
    }

    conversation.messages.forEach((message, index) => {
      const messageId = stableId("msg", [
        conversationId,
        conversation.sourceId,
        conversation.upstreamId ?? conversation.title,
        message.upstreamId ?? String(index),
        message.createdAt,
        message.text,
        message.thinking ?? ""
      ]);
      const rawEvidenceId = message.rawEvidenceUri ? rawIds.get(message.rawEvidenceUri) : undefined;
      this.db
        .query(
          `INSERT INTO messages
           (id, conversation_id, upstream_id, upstream_ids_json, role, created_at, updated_at, text, thinking, model_id, attachments_json, citations_json, media_json, raw_evidence_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          messageId,
          conversationId,
          message.upstreamId ?? null,
          JSON.stringify(message.upstreamIds ?? []),
          message.role,
          message.createdAt,
          message.updatedAt ?? null,
          message.text,
          message.thinking ?? null,
          message.modelId ?? null,
          JSON.stringify(message.attachments ?? []),
          JSON.stringify(message.citations ?? []),
          JSON.stringify(message.media ?? []),
          rawEvidenceId ?? retainedMessageRefs.get(messageMergeKey(message)) ?? null
        );
      this.db
        .query(
          "INSERT INTO conversation_fts (conversation_id, message_id, title, content) VALUES (?, ?, ?, ?)"
        )
        .run(conversationId, messageId, conversation.title, messageSearchText(message));
      messageCount += 1;
    });

    for (const diagnostic of conversation.diagnostics ?? []) {
      this.insertDiagnostic(diagnostic, importedAt);
    }

    return { messageCount, rawCount };
  }

  private finalizeBatchSourceStatus(batch: ImportBatchInput, importedAt: string, fullSourceImport: boolean): void {
    for (const diagnostic of batch.diagnostics ?? []) {
      this.insertDiagnostic(diagnostic, importedAt);
    }

    const sourceTotals = this.sourceTotals(batch.sourceId);
    const existingSource = fullSourceImport ? undefined : this.sources().find((source) => source.id === batch.sourceId);
    const health = batch.diagnostics?.some((diagnostic) => diagnostic.severity === "error")
      ? "partial"
      : existingSource?.health ?? "healthy";
    this.db
      .query(
        `INSERT INTO source_status
         (id, label, health, confidence, confidence_reason, last_import_at, conversations, messages, raw_evidence, cursor, schema_fingerprint, source_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           health = excluded.health,
           confidence = excluded.confidence,
           confidence_reason = excluded.confidence_reason,
           last_import_at = excluded.last_import_at,
           conversations = excluded.conversations,
           messages = excluded.messages,
           raw_evidence = excluded.raw_evidence,
           cursor = excluded.cursor,
           schema_fingerprint = excluded.schema_fingerprint,
           source_version = excluded.source_version`
      )
      .run(
        batch.sourceId,
        batch.sourceLabel,
        health,
        batch.confidence,
        batch.confidenceReason,
        importedAt,
        sourceTotals.conversations,
        sourceTotals.messages,
        sourceTotals.rawEvidence,
        batch.cursor ?? null,
        batch.schemaFingerprint ?? null,
        batch.sourceVersion ?? null
      );
  }

  private conversationExists(conversationId: string): boolean {
    const row = this.db.query("SELECT 1 AS present FROM conversations WHERE id = ? LIMIT 1").get(conversationId) as { present: number } | null;
    return row !== null;
  }

  markSourceAbsent(source: Pick<SourceStatus, "id" | "label" | "confidence" | "confidenceReason">): void {
    this.db
      .query(
        `INSERT INTO source_status
         (id, label, health, confidence, confidence_reason, conversations, messages, raw_evidence)
         VALUES (?, ?, 'absent', ?, ?, 0, 0, 0)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           health = excluded.health,
           confidence = excluded.confidence,
           confidence_reason = excluded.confidence_reason`
      )
      .run(source.id, source.label, source.confidence, source.confidenceReason);
  }

  sources(sourceId?: string): SourceStatus[] {
    const rows = sourceId
      ? (this.db.query("SELECT * FROM source_status WHERE id = ? ORDER BY id").all(sourceId) as SourceStatusRow[])
      : (this.db.query("SELECT * FROM source_status ORDER BY id").all() as SourceStatusRow[]);
    return rows.map((row) => {
      const status: SourceStatus = {
        id: row.id,
        label: row.label,
        health: row.health,
        confidence: row.confidence,
        confidenceReason: row.confidence_reason,
        conversations: row.conversations,
        messages: row.messages,
        rawEvidence: row.raw_evidence,
        diagnostics: this.diagnostics(row.id, 50)
      };
      if (row.last_import_at != null) status.lastImportAt = row.last_import_at;
      if (row.cursor != null) status.cursor = row.cursor;
      if (row.schema_fingerprint != null) status.schemaFingerprint = row.schema_fingerprint;
      if (row.source_version != null) status.sourceVersion = row.source_version;
      return status;
    });
  }

  search(query: string, options: { sourceId?: string; date?: string; limit?: number } = {}): SearchResultItem[] {
    const limit = normalizeSearchLimit(options.limit);
    const ftsQuery = toFtsQuery(query);
    const unique = new Map<string, SearchResultItem>();
    if (ftsQuery) this.appendFtsResults(unique, ftsQuery, query, options, limit);
    if (unique.size < limit) this.appendSubstringResults(unique, query, options, limit);

    return [...unique.values()];
  }

  private appendFtsResults(
    unique: Map<string, SearchResultItem>,
    ftsQuery: string,
    query: string,
    options: { sourceId?: string; date?: string },
    limit: number
  ): void {
    const sourceFilter = options.sourceId ? "AND c.source_id = $sourceId" : "";
    const dateFilter = options.date ? "AND c.updated_at >= $dateStart AND c.updated_at < $dateEnd" : "";
    const bindings = this.searchBindings(options, limit);
    if (!bindings) return;
    bindings.$query = ftsQuery;
    const rows = this.db
      .query(
        `SELECT c.*, f.message_id, bm25(conversation_fts) AS score, m.text AS message_text, m.thinking AS message_thinking
         FROM conversation_fts f
         JOIN conversations c ON c.id = f.conversation_id
         JOIN messages m ON m.id = f.message_id
         WHERE conversation_fts MATCH $query
         ${sourceFilter}
         ${dateFilter}
         ORDER BY score ASC, c.updated_at DESC
         LIMIT $limit`
      )
      .all(bindings) as SearchRow[];
    appendSearchRows(unique, rows, query, limit);
  }

  private appendSubstringResults(
    unique: Map<string, SearchResultItem>,
    query: string,
    options: { sourceId?: string; date?: string },
    limit: number
  ): void {
    const terms = queryTerms(query);
    if (terms.length === 0) return;
    const sourceFilter = options.sourceId ? "AND c.source_id = $sourceId" : "";
    const dateFilter = options.date ? "AND c.updated_at >= $dateStart AND c.updated_at < $dateEnd" : "";
    const termFilter = terms
      .map(
        (_, index) =>
          `(instr(lower(c.title), lower($term${index})) > 0 OR instr(lower(m.text), lower($term${index})) > 0 OR instr(lower(COALESCE(m.thinking, '')), lower($term${index})) > 0)`
      )
      .join(" AND ");
    const bindings = this.searchBindings(options, limit);
    if (!bindings) return;
    bindings.$limit = limit;
    terms.forEach((term, index) => {
      bindings[`$term${index}`] = term;
    });
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT c.*, m.id AS message_id, 0 AS score, m.text AS message_text, m.thinking AS message_thinking,
                  ROW_NUMBER() OVER (PARTITION BY c.id ORDER BY m.created_at DESC, m.id) AS match_rank
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
           WHERE ${termFilter}
           ${sourceFilter}
           ${dateFilter}
         )
         WHERE match_rank = 1
         ORDER BY updated_at DESC
         LIMIT $limit`
      )
      .all(bindings) as SearchRow[];
    appendSearchRows(unique, rows, query, limit);
  }

  private searchBindings(
    options: { sourceId?: string; date?: string },
    limit: number
  ): Record<string, string | number> | undefined {
    const bindings: Record<string, string | number> = { $limit: limit * 5 };
    if (options.sourceId) bindings.$sourceId = options.sourceId;
    if (options.date) {
      try {
        const range = localDayRangeUtc(options.date);
        bindings.$dateStart = range.start;
        bindings.$dateEnd = range.end;
      } catch {
        return undefined;
      }
    }
    return bindings;
  }

  today(date = localDateString(), limit = 8): ConversationRef[] {
    let range;
    try {
      range = localDayRangeUtc(date);
    } catch {
      return [];
    }
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT * FROM conversations
           WHERE updated_at >= ? AND updated_at < ?
           UNION
           SELECT * FROM conversations
           WHERE started_at >= ? AND started_at < ?
         )
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(range.start, range.end, range.start, range.end, limit) as ConversationRow[];

    return rows.map((row) => toConversationRef(row));
  }

  open(idPrefix: string): ConversationDetail | undefined | "ambiguous" {
    const rows = this.db
      .query("SELECT * FROM conversations WHERE id = ? OR id LIKE ? ORDER BY updated_at DESC")
      .all(idPrefix, `${idPrefix}%`) as ConversationRow[];
    if (rows.length > 1) return "ambiguous";
    const row = rows[0];
    if (!row) return undefined;

    // Browser messages are inserted in transcript order. Estimated dates can
    // precede the question or be identical across hundreds of replies.
    const order = row.source_id.startsWith("browser-extension-") ? "rowid" : "created_at, id";
    const messages = this.db
      .query(`SELECT id, role, created_at, updated_at, text, thinking, model_id, upstream_ids_json, attachments_json, citations_json, media_json, raw_evidence_id FROM messages WHERE conversation_id = ? ORDER BY ${order}`)
      .all(row.id) as MessageRow[];

    return {
      ...toConversationRef(row),
      messages: messages.map((message) => {
        const detail: ConversationDetail["messages"][number] = {
          id: message.id,
          role: message.role,
          createdAt: message.created_at,
          text: message.text
        };
        if (message.updated_at != null && message.updated_at.length > 0) detail.updatedAt = message.updated_at;
        if (message.thinking != null && message.thinking.length > 0) detail.thinking = message.thinking;
        if (message.model_id != null && message.model_id.length > 0) detail.modelId = message.model_id;
        const upstreamIds = parseJsonStringArray(message.upstream_ids_json);
        const attachments = parseJsonArray(message.attachments_json);
        const citations = parseJsonArray(message.citations_json);
        const media = parseJsonArray(message.media_json);
        if (upstreamIds.length > 0) detail.upstreamIds = upstreamIds;
        if (attachments.length > 0) detail.attachments = attachments as NonNullable<ConversationDetail["messages"][number]["attachments"]>;
        if (citations.length > 0) detail.citations = citations as NonNullable<ConversationDetail["messages"][number]["citations"]>;
        if (media.length > 0) detail.media = media as NonNullable<ConversationDetail["messages"][number]["media"]>;
        if (message.raw_evidence_id != null) detail.rawEvidenceId = message.raw_evidence_id;
        return detail;
      }),
      rawEvidenceRefs: JSON.parse(row.raw_evidence_refs_json) as string[],
      diagnostics: this.diagnostics(row.source_id)
    };
  }

  createBackup(exportedAt = new Date().toISOString()): LocalBackup {
    const conversationRows = this.db.query("SELECT * FROM conversations ORDER BY updated_at DESC").all() as Array<
      ConversationRow & { metadata_json: string }
    >;
    const conversations = conversationRows.map((row) => {
      const detail = this.open(row.id);
      if (!detail || detail === "ambiguous") throw new Error(`Could not open conversation ${row.id} for backup.`);
      return {
        ...detail,
        metadata: JSON.parse(row.metadata_json) as Record<string, unknown>
      };
    });
    const rawEvidence = this.db.query("SELECT * FROM raw_evidence ORDER BY created_at, id").all() as RawEvidenceRow[];

    return {
      format: "recallbase.local-backup",
      schemaVersion: 1,
      exportedAt,
      sources: this.sources(),
      conversations,
      rawEvidence,
      diagnostics: this.diagnostics()
    };
  }

  async writeBackup(path: string, exportedAt = new Date().toISOString()): Promise<BackupResult> {
    const checksum = createHash("sha256");
    const stream = createWriteStream(path, { encoding: "utf8" });
    let streamError: Error | undefined;
    const streamErrorPromise = new Promise<never>((_, reject) => {
      stream.once("error", (error) => {
        streamError = error instanceof Error ? error : new Error(String(error));
        reject(streamError);
      });
    });
    streamErrorPromise.catch(() => undefined);
    const throwIfStreamErrored = () => {
      if (streamError) throw streamError;
    };
    const write = async (chunk: string) => {
      throwIfStreamErrored();
      checksum.update(chunk);
      if (!stream.write(chunk)) await Promise.race([once(stream, "drain"), streamErrorPromise]);
      throwIfStreamErrored();
    };

    await write("{\n");
    await write(`  "format": "recallbase.local-backup",\n`);
    await write(`  "schemaVersion": 1,\n`);
    await write(`  "exportedAt": ${JSON.stringify(exportedAt)},\n`);
    await write(`  "sources": ${JSON.stringify(this.sources(), null, 2)},\n`);
    await write(`  "conversations": [\n`);
    let first = true;
    for (const row of this.db.query("SELECT * FROM conversations ORDER BY updated_at DESC").iterate() as Iterable<
      ConversationRow & { metadata_json: string }
    >) {
      const detail = this.open(row.id);
      if (!detail || detail === "ambiguous") throw new Error(`Could not open conversation ${row.id} for backup.`);
      const item = {
        ...detail,
        metadata: JSON.parse(row.metadata_json) as Record<string, unknown>
      };
      await write(`${first ? "" : ",\n"}${indent(JSON.stringify(item, null, 2), 4)}`);
      first = false;
    }
    await write("\n  ],\n");
    await this.writeBackupArray(write, "rawEvidence", "SELECT * FROM raw_evidence ORDER BY created_at, id", (row) => row);
    await write(",\n");
    await this.writeBackupArray(write, "diagnostics", "SELECT * FROM parser_diagnostics ORDER BY created_at DESC", (row) =>
      this.diagnosticFromRow(row as DiagnosticRow)
    );
    await write("\n");
    await write("}\n");

    await Promise.race([
      new Promise<void>((resolve) => stream.end(resolve)),
      streamErrorPromise
    ]);
    throwIfStreamErrored();

    return this.backupResultFromCounts(path, exportedAt, checksum.digest("hex"));
  }

  async writeSqliteBackup(path: string, exportedAt = new Date().toISOString()): Promise<BackupResult> {
    this.db.query("VACUUM INTO ?").run(path);
    return this.backupResultFromCounts(path, exportedAt, await hashFile(path));
  }

  backupResult(path: string, backup: LocalBackup, checksumSha256: string): BackupResult {
    return {
      path,
      exportedAt: backup.exportedAt,
      checksumSha256,
      counts: {
        sources: backup.sources.length,
        conversations: backup.conversations.length,
        messages: backup.conversations.reduce((sum, conversation) => sum + conversation.messages.length, 0),
        rawEvidence: backup.rawEvidence.length,
        diagnostics: backup.diagnostics.length
      }
    };
  }

  private backupResultFromCounts(path: string, exportedAt: string, checksumSha256: string): BackupResult {
    const count = (table: string) => (this.db.query(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
    return {
      path,
      exportedAt,
      checksumSha256,
      counts: {
        sources: count("source_status"),
        conversations: count("conversations"),
        messages: count("messages"),
        rawEvidence: count("raw_evidence"),
        diagnostics: count("parser_diagnostics")
      }
    };
  }

  private sourceTotals(sourceId: string): { conversations: number; messages: number; rawEvidence: number } {
    const conversations = this.db
      .query("SELECT COUNT(*) AS count, COALESCE(SUM(message_count), 0) AS messages FROM conversations WHERE source_id = ?")
      .get(sourceId) as { count: number; messages: number };
    const rawEvidence = this.db.query("SELECT COUNT(*) AS count FROM raw_evidence WHERE source_id = ?").get(sourceId) as { count: number };
    return {
      conversations: conversations.count,
      messages: conversations.messages,
      rawEvidence: rawEvidence.count
    };
  }

  private insertDiagnostic(diagnostic: Diagnostic, createdAt: string): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO parser_diagnostics
         (id, source_id, severity, code, message, evidence_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        stableId("diag", [
          diagnostic.sourceId,
          diagnostic.severity,
          diagnostic.code,
          diagnostic.message,
          diagnostic.evidenceRef
        ]),
        diagnostic.sourceId ?? null,
        diagnostic.severity,
        diagnostic.code,
        diagnostic.message,
        diagnostic.evidenceRef ?? null,
        createdAt
      );
  }

  private resolveConversationId(conversation: NormalizedConversationInput): string {
    const existingId = this.findExistingConversationId(conversation);
    return existingId ?? conversationIdFor(conversation);
  }

  private findExistingConversationId(conversation: NormalizedConversationInput): string | undefined {
    const exactId = this.findExactConversationId(conversation);
    if (exactId) return exactId;

    const aliases = upstreamIdentityAliases(conversation).filter((alias) => alias !== conversation.upstreamId);
    if (aliases.length > 0) {
      const placeholders = aliases.map(() => "?").join(", ");
      const row = this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND upstream_id IN (${placeholders})
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`
        )
        .get(conversation.sourceId, ...aliases) as { id: string } | undefined;
      if (row) return row.id;
    }

    return undefined;
  }

  private findExactConversationId(conversation: NormalizedConversationInput): string | undefined {
    const captureSignature = metadataString(conversation.metadata, "captureSignature");
    if (captureSignature) {
      const row = this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND json_extract(metadata_json, '$.captureSignature') = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`
        )
        .get(conversation.sourceId, captureSignature) as { id: string } | undefined;
      if (row) return row.id;
    }

    if (conversation.upstreamId) {
      const row = this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND upstream_id = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`
        )
        .get(conversation.sourceId, conversation.upstreamId) as { id: string } | undefined;
      if (row) return row.id;
    }

    return undefined;
  }

  private deleteDuplicateConversations(conversation: NormalizedConversationInput, canonicalId: string): void {
    this.deleteConversationIds(this.findDuplicateConversationIds(conversation, canonicalId));
  }

  private deleteConversationIds(duplicateIds: string[]): void {
    if (duplicateIds.length === 0) return;

    const placeholders = duplicateIds.map(() => "?").join(", ");
    this.db.query(`DELETE FROM conversation_fts WHERE conversation_id IN (${placeholders})`).run(...duplicateIds);
    this.db.query(`DELETE FROM messages WHERE conversation_id IN (${placeholders})`).run(...duplicateIds);
    this.db.query(`DELETE FROM conversations WHERE id IN (${placeholders})`).run(...duplicateIds);
  }

  private deleteSourceConversationsExcept(sourceId: string, keepIds: string[]): void {
    const rows = this.db.query("SELECT id FROM conversations WHERE source_id = ?").all(sourceId) as Array<{ id: string }>;
    const keep = new Set(keepIds);
    const deleteIds = rows.map((row) => row.id).filter((id) => !keep.has(id));
    this.deleteConversationIds(deleteIds);
  }

  private mergeWithExistingConversation(conversation: NormalizedConversationInput, conversationId: string, retainedRefs: Set<string>, retainedMessageRefs: Map<string, string>): NormalizedConversationInput {
    if (!this.findExactConversationId(conversation)) return conversation;
    const existingIds = [conversationId, ...this.findExactDuplicateConversationIds(conversation, conversationId)];
    const placeholders = existingIds.map(() => "?").join(", ");
    const rows = this.db
      .query(`SELECT started_at, updated_at, raw_evidence_refs_json FROM conversations WHERE id IN (${placeholders})`)
      .all(...existingIds) as Array<{ started_at: string; updated_at: string; raw_evidence_refs_json: string }>;
    for (const row of rows) {
      for (const ref of parseJsonStringArray(row.raw_evidence_refs_json)) retainedRefs.add(ref);
    }
    if (rows.length === 0) return conversation;

    const existingMessages = this.db
      .query(`SELECT upstream_id, upstream_ids_json, role, created_at, updated_at, text, thinking, model_id, attachments_json, citations_json, media_json, raw_evidence_id FROM messages WHERE conversation_id IN (${placeholders}) ORDER BY ${conversation.sourceId.startsWith("browser-extension-") ? "rowid" : "created_at, id"}`)
      .all(...existingIds) as Array<{
        upstream_id: string | null;
        upstream_ids_json: string;
        role: NormalizedMessageInput["role"];
        created_at: string;
        updated_at: string | null;
        text: string;
        thinking: string | null;
        model_id: string | null;
        attachments_json: string;
        citations_json: string;
        media_json: string;
        raw_evidence_id: string | null;
      }>;
    const startedAt = rows.reduce((earliest, row) => earlierIso(earliest, row.started_at), conversation.startedAt);
    const updatedAt = rows.reduce((latest, row) => laterIso(latest, row.updated_at), conversation.updatedAt);

    return {
      ...conversation,
      startedAt,
      updatedAt,
      messages: mergeMessages(
        existingMessages.map((message) => {
          const input: NormalizedMessageInput = {
            role: message.role,
            createdAt: message.created_at,
            text: message.text
          };
          if (message.updated_at != null && message.updated_at.length > 0) input.updatedAt = message.updated_at;
          if (message.thinking != null && message.thinking.length > 0) input.thinking = message.thinking;
          if (message.model_id != null && message.model_id.length > 0) input.modelId = message.model_id;
          const upstreamIds = parseJsonStringArray(message.upstream_ids_json);
          const attachments = parseJsonArray(message.attachments_json);
          const citations = parseJsonArray(message.citations_json);
          const media = parseJsonArray(message.media_json);
          if (upstreamIds.length > 0) input.upstreamIds = upstreamIds;
          if (attachments.length > 0) input.attachments = attachments as NonNullable<NormalizedMessageInput["attachments"]>;
          if (citations.length > 0) input.citations = citations as NonNullable<NormalizedMessageInput["citations"]>;
          if (media.length > 0) input.media = media as NonNullable<NormalizedMessageInput["media"]>;
          if (message.upstream_id != null) input.upstreamId = message.upstream_id;
          if (message.raw_evidence_id) retainedMessageRefs.set(messageMergeKey(input), message.raw_evidence_id);
          return input;
        }),
        conversation.messages
      )
    };
  }

  private findExactDuplicateConversationIds(conversation: NormalizedConversationInput, canonicalId: string): string[] {
    const ids = new Set<string>();
    const captureSignature = metadataString(conversation.metadata, "captureSignature");
    if (captureSignature) {
      for (const row of this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND json_extract(metadata_json, '$.captureSignature') = ? AND id != ?`
        )
        .all(conversation.sourceId, captureSignature, canonicalId) as Array<{ id: string }>) {
        ids.add(row.id);
      }
    }

    if (conversation.upstreamId) {
      for (const row of this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND upstream_id = ? AND id != ?`
        )
        .all(conversation.sourceId, conversation.upstreamId, canonicalId) as Array<{ id: string }>) {
        ids.add(row.id);
      }
    }

    return [...ids];
  }

  private findDuplicateConversationIds(conversation: NormalizedConversationInput, canonicalId: string): string[] {
    const ids = new Set<string>();
    const captureSignature = metadataString(conversation.metadata, "captureSignature");
    if (captureSignature) {
      for (const row of this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND json_extract(metadata_json, '$.captureSignature') = ? AND id != ?`
        )
        .all(conversation.sourceId, captureSignature, canonicalId) as Array<{ id: string }>) {
        ids.add(row.id);
      }
    }

    const aliases = upstreamIdentityAliases(conversation);
    if (aliases.length > 0) {
      const placeholders = aliases.map(() => "?").join(", ");
      for (const row of this.db
        .query(
          `SELECT id FROM conversations
           WHERE source_id = ? AND upstream_id IN (${placeholders}) AND id != ?`
        )
        .all(conversation.sourceId, ...aliases, canonicalId) as Array<{ id: string }>) {
        ids.add(row.id);
      }
    }

    return [...ids];
  }

  private async writeBackupArray<T>(
    write: (chunk: string) => Promise<void>,
    key: string,
    query: string,
    mapRow: (row: T) => unknown
  ): Promise<void> {
    await write(`  "${key}": [\n`);
    let first = true;
    for (const row of this.db.query(query).iterate() as Iterable<T>) {
      await write(`${first ? "" : ",\n"}${indent(JSON.stringify(mapRow(row), null, 2), 4)}`);
      first = false;
    }
    await write("\n  ]");
  }

  private diagnostics(sourceId?: string, limit?: number): Diagnostic[] {
    const limitClause = limit === undefined ? "" : " LIMIT ?";
    const rows = sourceId
      ? (this.db
          .query(`SELECT * FROM parser_diagnostics WHERE source_id = ? ORDER BY created_at DESC${limitClause}`)
          .all(...(limit === undefined ? [sourceId] : [sourceId, limit])) as DiagnosticRow[])
      : (this.db
          .query(`SELECT * FROM parser_diagnostics ORDER BY created_at DESC${limitClause}`)
          .all(...(limit === undefined ? [] : [limit])) as DiagnosticRow[]);
    return rows.map((row) => this.diagnosticFromRow(row));
  }

  private diagnosticFromRow(row: DiagnosticRow): Diagnostic {
    const diagnostic: Diagnostic = {
      severity: row.severity,
      code: row.code,
      message: row.message
    };
    if (row.source_id != null) diagnostic.sourceId = row.source_id;
    if (row.evidence_ref != null) diagnostic.evidenceRef = row.evidence_ref;
    return diagnostic;
  }
}

export function conversationIdFor(conversation: NormalizedConversationInput): string {
  const captureSignature = metadataString(conversation.metadata, "captureSignature");
  if (captureSignature) {
    return stableId("conv", [conversation.sourceId, "captureSignature", captureSignature]);
  }

  if (conversation.upstreamId) {
    return stableId("conv", [conversation.sourceId, "upstreamId", conversation.upstreamId]);
  }

  return stableId("conv", [
    conversation.sourceId,
    conversation.title,
    conversation.startedAt,
    conversation.messages.map((message) => message.upstreamId ?? `${message.text}\u001f${message.thinking ?? ""}`).join("\u001e")
  ]);
}

function mergeBatchConversations(conversations: NormalizedConversationInput[]): NormalizedConversationInput[] {
  const merged = new Map<string, NormalizedConversationInput>();
  for (const conversation of conversations) {
    const key = batchConversationKey(conversation);
    const existing = merged.get(key);
    if (!existing) {
      const copy: NormalizedConversationInput = {
        ...conversation,
        messages: [...conversation.messages],
        rawEvidence: [...conversation.rawEvidence]
      };
      if (conversation.diagnostics) copy.diagnostics = [...conversation.diagnostics];
      if (conversation.metadata) copy.metadata = { ...conversation.metadata };
      merged.set(key, copy);
      continue;
    }

    existing.startedAt = earlierIso(existing.startedAt, conversation.startedAt);
    existing.updatedAt = laterIso(existing.updatedAt, conversation.updatedAt);
    existing.messages = mergeMessages(existing.messages, conversation.messages);
    existing.rawEvidence = mergeRawEvidence(existing.rawEvidence, conversation.rawEvidence);
    const diagnostics = mergeDiagnostics(existing.diagnostics, conversation.diagnostics);
    if (diagnostics) existing.diagnostics = diagnostics;
    else delete existing.diagnostics;
    const metadata = mergeMetadata(existing.metadata, conversation.metadata);
    if (metadata) existing.metadata = metadata;
    else delete existing.metadata;
  }
  return [...merged.values()];
}

function batchConversationKey(conversation: NormalizedConversationInput): string {
  const captureSignature = metadataString(conversation.metadata, "captureSignature");
  if (captureSignature) return `${conversation.sourceId}\u001fmetadata:captureSignature\u001f${captureSignature}`;
  if (conversation.upstreamId) return `${conversation.sourceId}\u001fupstreamId\u001f${conversation.upstreamId}`;
  return `${conversation.sourceId}\u001fid\u001f${conversationIdFor(conversation)}`;
}

function mergeMessages(left: NormalizedMessageInput[], right: NormalizedMessageInput[]): NormalizedMessageInput[] {
  const indexesByKey = new Map<string, number>();
  const result: NormalizedMessageInput[] = [];
  for (const message of [...left, ...right]) {
    const key = messageMergeKey(message);
    const existingIndex = indexesByKey.get(key);
    if (existingIndex !== undefined) {
      result[existingIndex] = mergeMessageMetadata(result[existingIndex]!, message);
      continue;
    }
    indexesByKey.set(key, result.length);
    result.push(message);
  }
  return result;
}

function messageMergeKey(message: NormalizedMessageInput): string {
  return message.upstreamId
    ? `${message.upstreamId}\u001f${message.role}\u001f${message.text}\u001f${message.thinking ?? ""}`
    : `${message.role}\u001f${message.createdAt}\u001f${message.text}\u001f${message.thinking ?? ""}`;
}

function mergeMessageMetadata(left: NormalizedMessageInput, right: NormalizedMessageInput): NormalizedMessageInput {
  const merged: NormalizedMessageInput = { ...left };
  if (right.updatedAt) merged.updatedAt = left.updatedAt ? laterIso(left.updatedAt, right.updatedAt) : right.updatedAt;
  if (right.modelId) merged.modelId = right.modelId;
  const upstreamIds = mergeMetadataArrays(left.upstreamIds, right.upstreamIds);
  if (upstreamIds.length > 0) merged.upstreamIds = upstreamIds as NonNullable<NormalizedMessageInput["upstreamIds"]>;
  const attachments = mergeMetadataArrays(left.attachments, right.attachments);
  const citations = mergeMetadataArrays(left.citations, right.citations);
  const media = mergeMetadataArrays(left.media, right.media);
  if (attachments.length > 0) merged.attachments = attachments as NonNullable<NormalizedMessageInput["attachments"]>;
  if (citations.length > 0) merged.citations = citations as NonNullable<NormalizedMessageInput["citations"]>;
  if (media.length > 0) merged.media = media as NonNullable<NormalizedMessageInput["media"]>;
  return merged;
}

function mergeMetadataArrays<T>(left: T[] | undefined, right: T[] | undefined): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const item of [...(left ?? []), ...(right ?? [])]) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

function messageSearchText(message: Pick<NormalizedMessageInput, "text" | "thinking">): string {
  return [message.text, message.thinking].filter(Boolean).join("\n");
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonStringArray(value: string): string[] {
  return parseJsonArray(value).filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function messageSnippet(text: string, thinking: string | null, query: string): string {
  const terms = searchTerms(query);
  const thinkingText = thinking ?? "";
  const textMatches = terms.filter((term) => includesNormalized(text, term)).length;
  const thinkingMatches = terms.filter((term) => includesNormalized(thinkingText, term)).length;
  if (thinkingText && thinkingMatches > textMatches) return `[thinking] ${makeSnippet(thinkingText, query)}`;
  return makeSnippet(text || thinkingText, query);
}

function appendSearchRows(
  unique: Map<string, SearchResultItem>,
  rows: SearchRow[],
  query: string,
  limit: number
): void {
  for (const row of rows) {
    if (unique.has(row.id)) continue;
    unique.set(row.id, {
      ...toConversationRef(row, messageSnippet(row.message_text, row.message_thinking, query)),
      score: row.score,
      matchedMessageId: row.message_id,
      uri: conversationUri(row.id)
    });
    if (unique.size >= limit) break;
  }
}

function searchTerms(query: string): string[] {
  return queryTerms(query).map((term) => term.toLocaleLowerCase());
}

function includesNormalized(text: string, term: string): boolean {
  return normalizeSearchText(text).toLocaleLowerCase().includes(term);
}

function mergeRawEvidence(left: RawEvidenceInput[], right: RawEvidenceInput[]): RawEvidenceInput[] {
  const seen = new Set<string>();
  const result: RawEvidenceInput[] = [];
  for (const raw of [...left, ...right]) {
    const key = `${raw.uri}\u001f${raw.content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(raw);
  }
  return result;
}

function mergeDiagnostics(left: Diagnostic[] | undefined, right: Diagnostic[] | undefined): Diagnostic[] | undefined {
  const merged = [...(left ?? []), ...(right ?? [])];
  return merged.length > 0 ? merged : undefined;
}

function mergeMetadata(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!left) return right ? { ...right } : undefined;
  if (!right) return left;
  return { ...right, ...left };
}

function computeBrowserMessagesDigest(messages: NormalizedMessageInput[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function hasErrorDiagnostics(batch: ImportBatchInput): boolean {
  return (
    batch.diagnostics?.some((diagnostic) => diagnostic.severity === "error") ||
    batch.conversations.some((conversation) => conversation.diagnostics?.some((diagnostic) => diagnostic.severity === "error"))
  ) ?? false;
}

function hasNonInfoDiagnostics(batch: ImportBatchInput): boolean {
  return (
    batch.diagnostics?.some((diagnostic) => diagnostic.severity !== "info") ||
    batch.conversations.some((conversation) => conversation.diagnostics?.some((diagnostic) => diagnostic.severity !== "info"))
  ) ?? false;
}

function earlierIso(left: string, right: string): string {
  return right < left ? right : left;
}

function laterIso(left: string, right: string): string {
  return right > left ? right : left;
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function upstreamIdentityAliases(conversation: NormalizedConversationInput): string[] {
  if (!conversation.sourceId.startsWith("browser-extension-")) {
    return conversation.upstreamId ? [conversation.upstreamId] : [];
  }

  const site = conversation.sourceId.slice("browser-extension-".length);
  if (/#(?:branch|part):/.test(conversation.upstreamId ?? "") || !hasBrowserPathIdentityAliases(site)) {
    return conversation.upstreamId ? [conversation.upstreamId] : [];
  }
  const url = metadataString(conversation.metadata, "url");
  const aliases = new Set<string>();
  const canonicalId = canonicalBrowserConversationId(site, url, conversation.upstreamId);
  if (canonicalId) aliases.add(canonicalId);
  if (conversation.upstreamId) aliases.add(conversation.upstreamId);
  const pathId = pathIdFromUrl(url);
  if (pathId) aliases.add(pathId);
  if (url) aliases.add(url);
  return [...aliases];
}

function hasBrowserPathIdentityAliases(site: string): boolean {
  return site === "claude" ||
    site === "perplexity" ||
    site === "deepseek" ||
    site === "kimi" ||
    site === "grok" ||
    site === "microsoft-copilot" ||
    site === "yuanbao" ||
    site === "gemini" ||
    site === "notebooklm" ||
    site === "google-ai-studio" ||
    site === "github-copilot";
}

function canonicalBrowserConversationId(site: string, url: string | undefined, upstreamId: string | undefined): string | undefined {
  if (site === "claude") return matchPath(url, /\/chat\/([^/?#]+)/);
  if (site === "perplexity") return perplexityThreadId(upstreamId) ?? matchPath(url, /\/(?:search|session)\/([^/?#]+)/);
  if (site === "deepseek") return matchPath(url, /\/a\/chat\/s\/([^/?#]+)/);
  if (site === "kimi") return matchPath(url, /\/chat\/([^/?#]+)/);
  if (site === "grok") return matchPath(url, /\/(?:chat|c)\/([^/?#]+)/);
  if (site === "microsoft-copilot") return matchPath(url, /\/chat\/conversation\/([^/?#]+)/) ?? matchPath(url, /\/(?:chats?|threads?)\/(?!all(?:\/|$)|conversation(?:\/|$))([^/?#]+)/);
  if (site === "yuanbao") return matchPath(url, /\/chat\/[^/?#]+\/([^/?#]+)/);
  if (site === "gemini") return lastPathPart(url);
  if (site === "notebooklm") return matchPath(url, /\/notebook\/([^/?#]+)/);
  if (site === "google-ai-studio") return matchPath(url, /\/(?:app\/)?(?:u\/\d+\/)?prompts\/([^/?#]+)/);
  if (site === "github-copilot") return matchPath(url, /\/copilot\/(?:c|tasks)\/([^/?#]+)/);
  return upstreamId;
}

function perplexityThreadId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const searchPrefix = /^(?:search|session)_(.+)$/.exec(value);
  if (searchPrefix?.[1]) return searchPrefix[1];
  const nestedSearchPrefix = /_(?:search|session)_(.+)$/.exec(value);
  if (nestedSearchPrefix?.[1]) return nestedSearchPrefix[1];
  return value;
}

function matchPath(value: string | undefined, pattern: RegExp): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const match = pattern.exec(url.pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function lastPathPart(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.pathname.split("/").filter(Boolean).at(-1);
  } catch {
    return undefined;
  }
}

function pathIdFromUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/^\/+|\/+$/g, "");
    return path.length > 0 ? path.replace(/\//g, "_") : undefined;
  } catch {
    return undefined;
  }
}

function toConversationRef(row: ConversationRow, snippet?: string): ConversationRef {
  const ref: ConversationRef = {
    id: row.id,
    sourceId: row.source_id,
    sourceLabel: row.source_label,
    title: row.title,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count
  };
  if (snippet !== undefined) ref.snippet = snippet;
  return ref;
}

function indent(value: string, spaces: number): string {
  const prefix = " ".repeat(spaces);
  return value
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

async function hashFile(path: string): Promise<string> {
  const checksum = createHash("sha256");
  const stream = createReadStream(path);
  stream.on("data", (chunk) => checksum.update(chunk));
  await new Promise<void>((resolve, reject) => {
    stream.once("end", resolve);
    stream.once("error", reject);
  });
  return checksum.digest("hex");
}
