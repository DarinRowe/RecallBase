import { describe, expect, test } from "bun:test";
import { LocalDatabase } from "@recallbase/core";
import { browserSites } from "@recallbase/contracts";
import { encodeNativeMessage, decodeNativeMessage, parseNativeRequest, readNativeMessage } from "../src/extension/native-protocol";
import { capturePayloadToImportBatch, handleExtensionHostRequest } from "../src/commands/extension-host";
import packageJson from "../../../package.json";

const payload = {
  schemaVersion: 1 as const,
  sourceId: "browser-extension-chatgpt",
  sourceLabel: "ChatGPT",
  site: "chatgpt",
  upstreamConversationId: "conversation-1",
  url: "https://chatgpt.com/c/conversation-1?token=secret#fragment",
  title: "Browser capture",
  capturedAt: "2026-05-21T10:00:00.000Z",
  startedAt: "2026-05-21T10:00:00.000Z",
  updatedAt: "2026-05-21T10:01:00.000Z",
  branch: { leafId: "m2", pathIds: ["root", "m1", "m2"], createdAt: "2026-05-21T10:01:00.000Z" },
  messages: [
    { upstreamId: "m1", role: "user" as const, createdAt: "2026-05-21T10:00:00.000Z", text: "Capture this ChatGPT thread." },
    {
      upstreamId: "m2",
      upstreamIds: ["m2", "tool-image"],
      role: "assistant" as const,
      createdAt: "2026-05-21T10:01:00.000Z",
      updatedAt: "2026-05-21T10:01:30.000Z",
      text: "Import it into local RecallBase. ![chart](https://example.com/chart.png?signature=secret#frag)",
      thinking: "Use the native host. ![draft](<https://example.com/draft.png?token=secret#frag>)",
      modelId: "gpt-5",
      attachments: [{
        id: "attachment-1",
        name: "notes.md",
        mimeType: "text/markdown",
        source: "chatgpt",
        sizeBytes: 42,
        url: "https://example.com/notes.md?token=secret#frag",
        width: 640,
        height: 480
      }],
      citations: [{ title: "Docs", url: "https://example.com/docs?token=secret#section", source: "chatgpt" }],
      media: [{
        type: "image" as const,
        url: "https://example.com/image.png?signature=secret",
        title: "Chart",
        description: "A generated chart",
        thumbnailUrl: "https://example.com/thumb.png?token=secret#frag",
        duration: "PT1M02S",
        views: 123,
        uploadedAt: "2026-01-01",
        source: "chatgpt"
      }]
    }
  ],
  diagnostics: [],
  captureSignature: "sig-1"
};

describe("extension native host", () => {
  test("publishes only complete revisions, preserves provider order and retires stale parts", async () => {
    const db = new LocalDatabase();
    const context = { flags: { json: true, force: false, dbPath: ":memory:", roots: [], sourceIds: [] }, db };
    async function send(revision: string, count: number, index: number, base = "project") {
      const id = count === 1 ? base : base + "#part:" + index;
      const request = parseNativeRequest({ type: "import", protocolVersion: 1, payload: {
        ...payload, site: "gemini", sourceId: "browser-extension-gemini", sourceLabel: "Gemini",
        url: "https://gemini.google.com/app/project", upstreamConversationId: id,
        captureSignature: revision + "-" + id, snapshot: { revision, count },
        messages: payload.messages.map((m, i) => ({ ...m, text: revision + " text " + index + " " + i,
          createdAt: payload.messages[1 - i]!.createdAt }))
      } });
      expect(await handleExtensionHostRequest(context, request)).toMatchObject({ ok: true, result: { conversations: 1 } });
    }
    await send("branch", 1, 1, "project#branch:abc");
    await send("initial", 1, 1);
    await send("expanded", 3, 3);
    await send("expanded", 3, 1);
    expect(db.search("initial")).toHaveLength(1);
    expect(db.search("expanded")).toHaveLength(0);
    await send("expanded", 3, 2);
    expect(db.search("expanded")).toHaveLength(3);
    expect(db.search("initial")).toHaveLength(0);
    await send("shortened", 2, 1);
    await send("shortened", 2, 1);
    expect(db.search("expanded")).toHaveLength(3);
    await send("shortened", 2, 2);
    expect(db.search("expanded")).toHaveLength(0);
    expect(db.search("shortened")).toHaveLength(2);
    await send("finalized", 1, 1);
    expect(db.search("shortened")).toHaveLength(0);
    expect(db.search("branch")).toHaveLength(1);
    expect(db.open(db.search("finalized")[0]!.id)).toMatchObject({
      messageCount: 2, messages: [{ role: "user" }, { role: "assistant" }]
    });
    expect(db.sources()[0]?.conversations).toBe(2);
    db.close();
  });

  test("refreshes unchanged parts without rebuilding message or search rows", () => {
    const db = new LocalDatabase();
    const send = (revision: string, part: number, text: string, title = "same") => {
      const snapshot = { count: 2, revision };
      const batch = capturePayloadToImportBatch({
        ...payload, snapshot, title, captureSignature: revision + "-" + part,
        upstreamConversationId: "conversation-1#part:" + part,
        messages: [{ ...payload.messages[0]!, text }]
      });
      db.importBrowserSnapshot(batch, snapshot);
    };
    send("old", 1, "unchanged");
    send("old", 2, "outdated");
    db.db.run("CREATE TEMP TABLE writes (n INTEGER)");
    db.db.run("CREATE TEMP TRIGGER count_writes AFTER INSERT ON messages BEGIN INSERT INTO writes VALUES (1); END");
    const writes = () => db.db.query("SELECT count(*) AS n FROM writes").get();
    send("next", 2, "newer");
    expect(writes()).toEqual({ n: 0 });
    expect(db.search("outdated")).toHaveLength(1);
    send("next", 1, "unchanged");
    expect(writes()).toEqual({ n: 1 });
    expect(db.search("outdated")).toHaveLength(0);
    expect(db.search("unchanged")).toHaveLength(1);
    expect(db.search("newer")).toHaveLength(1);
    expect(db.db.query("SELECT count(*) AS n FROM conversations WHERE json_extract(metadata_json, '$.captureSignature') LIKE 'next-%'").get()).toEqual({ n: 2 });
    send("last", 1, "unchanged", "renamed");
    send("last", 2, "newer");
    expect(writes()).toEqual({ n: 2 });
    expect(db.search("renamed")).toHaveLength(1);
    db.close();
  });

  test("rejects invalid native snapshot boundaries", () => {
    for (const count of [0, 1, 2, 3.5, 33]) {
      expect(() => parseNativeRequest({ type: "import", protocolVersion: 1, payload: {
        ...payload, upstreamConversationId: "project#part:3", snapshot: { count, revision: "abc" }
      } })).toThrow();
    }
  });

  test("health reports the package version", async () => {
    const db = new LocalDatabase();
    const response = await handleExtensionHostRequest({ flags: { json: true, force: false, dbPath: ":memory:", roots: [], sourceIds: [] }, db }, {
      type: "health",
      protocolVersion: 1
    });

    expect(response).toMatchObject({ ok: true, type: "health", version: packageJson.version });
    expect(response).not.toHaveProperty("dbPath");
  });

  test("imports a browser capture into local search", async () => {
    const db = new LocalDatabase();
    const response = await handleExtensionHostRequest({ flags: { json: true, force: false, dbPath: ":memory:", roots: [], sourceIds: [] }, db }, {
      type: "import",
      protocolVersion: 1,
      payload
    });

    expect(response.ok).toBe(true);
    expect(db.search("ChatGPT thread")).toHaveLength(1);
    const opened = db.open(db.search("RecallBase")[0]!.id);
    expect(opened).toMatchObject({
      sourceId: "browser-extension-chatgpt",
      sourceLabel: "ChatGPT",
      messageCount: 2
    });
    if (opened && opened !== "ambiguous") {
      expect(capturePayloadToImportBatch(payload).conversations[0]?.messages[1]?.updatedAt).toBe("2026-05-21T10:01:30.000Z");
      expect(capturePayloadToImportBatch(payload).conversations[0]?.messages[1]?.upstreamIds).toEqual(["m2", "tool-image"]);
      expect(capturePayloadToImportBatch(payload).conversations[0]?.metadata?.branch).toEqual({ leafId: "m2", pathIds: ["root", "m1", "m2"], createdAt: "2026-05-21T10:01:00.000Z" });
      expect(opened.messages[1]?.upstreamIds).toEqual(["m2", "tool-image"]);
      expect(opened.messages[1]?.text).toContain("![chart](https://example.com/chart.png)");
      expect(opened.messages[1]?.thinking).toBe("Use the native host. ![draft](<https://example.com/draft.png>)");
      expect(opened.messages[1]?.modelId).toBe("gpt-5");
      expect(opened.messages[1]?.attachments).toEqual([{
        id: "attachment-1",
        name: "notes.md",
        mimeType: "text/markdown",
        sizeBytes: 42,
        url: "https://example.com/notes.md",
        width: 640,
        height: 480,
        source: "chatgpt"
      }]);
      expect(opened.messages[1]?.citations).toEqual([{ title: "Docs", url: "https://example.com/docs", source: "chatgpt" }]);
      expect(opened.messages[1]?.media).toEqual([{
        type: "image",
        url: "https://example.com/image.png",
        title: "Chart",
        description: "A generated chart",
        thumbnailUrl: "https://example.com/thumb.png",
        duration: "PT1M02S",
        views: 123,
        uploadedAt: "2026-01-01",
        source: "chatgpt"
      }]);
      expect(JSON.stringify(opened.messages[1])).not.toContain("signature=secret");
      expect(JSON.stringify(opened.messages[1])).not.toContain("token=secret");
    }
  });

  test("repeated import is idempotent", () => {
    const db = new LocalDatabase();
    const batch = capturePayloadToImportBatch(payload);

    db.importBatch(batch);
    db.importBatch(batch);

    expect(db.search("local RecallBase")).toHaveLength(1);
    const opened = db.open(db.search("local RecallBase")[0]!.id);
    expect(batch.conversations[0]?.metadata?.url).toBe("https://chatgpt.com/c/conversation-1");
    if (opened && opened !== "ambiguous") {
      expect(opened.messages[1]?.modelId).toBe("gpt-5");
      expect(opened.messages[1]?.citations).toEqual([{ title: "Docs", url: "https://example.com/docs", source: "chatgpt" }]);
      expect(opened.messages[1]?.media?.[0]).toMatchObject({ type: "image", url: "https://example.com/image.png", thumbnailUrl: "https://example.com/thumb.png" });
    }
  });

  test("imports ChatGPT alternate branches as separate conversations", () => {
    const db = new LocalDatabase();
    db.importBatch(capturePayloadToImportBatch(payload));
    db.importBatch(capturePayloadToImportBatch({
      ...payload,
      upstreamConversationId: "conversation-1#branch:a-old",
      title: "Browser capture (Alternate branch 1)",
      captureSignature: "sig-branch-a-old",
      messages: [
        { upstreamId: "u-old", role: "user", createdAt: "2026-05-21T09:00:00.000Z", text: "Old branch prompt." },
        { upstreamId: "a-old", role: "assistant", createdAt: "2026-05-21T09:01:00.000Z", text: "Old branch answer." }
      ]
    }));

    expect(db.sources().find((source) => source.id === "browser-extension-chatgpt")).toMatchObject({
      conversations: 2,
      messages: 4
    });
    expect(db.search("Old branch answer")).toHaveLength(1);
    expect(db.search("Capture this ChatGPT thread")).toHaveLength(1);
  });

  test("round-trips length-prefixed native messages", () => {
    const decoded = decodeNativeMessage(encodeNativeMessage({ type: "health", protocolVersion: 1 }));

    expect(decoded).toEqual({ type: "health", protocolVersion: 1 });
  });

  test("reads one native message frame without waiting for stdin EOF", () => {
    const frame = encodeNativeMessage({ type: "health", protocolVersion: 1 });
    let cursor = 0;
    const decoded = readNativeMessage((buffer, offset, length) => {
      const chunkLength = Math.min(length, 2, frame.byteLength - cursor);
      if (chunkLength <= 0) throw new Error("reader should not wait for EOF");
      buffer.set(frame.slice(cursor, cursor + chunkLength), offset);
      cursor += chunkLength;
      return chunkLength;
    });

    expect(decoded).toEqual({ type: "health", protocolVersion: 1 });
    expect(cursor).toBe(frame.byteLength);
  });

  test("malformed payload returns bounded protocol error", async () => {
    const db = new LocalDatabase();
    const response = await handleExtensionHostRequest({ flags: { json: true, force: false, dbPath: ":memory:", roots: [], sourceIds: [] }, db }, {
      type: "import",
      protocolVersion: 1,
      payload: { ...payload, sourceId: "browser-extension:chatgpt" }
    });

    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error.message).toContain("Invalid sourceId");
  });

  test("rejects unsupported browser capture hosts and source mismatches", async () => {
    expect(() => capturePayloadToImportBatch({ ...payload, url: "https://example.com/c/conversation-1" }))
      .toThrow("not supported");
    expect(() => capturePayloadToImportBatch({ ...payload, sourceId: "browser-extension-claude" }))
      .toThrow("not supported");
    expect(() => capturePayloadToImportBatch({ ...payload, url: "http://chatgpt.com/c/conversation-1" }))
      .toThrow("HTTPS");
  });

  test("accepts newly supported browser capture sources", () => {
    const supported = [
      ["perplexity", "Perplexity", "https://www.perplexity.ai/search/what-is-recallbase"],
      ["notebooklm", "NotebookLM", "https://notebooklm.google.com/notebook/abc123"],
      ["google-ai-studio", "Google AI Studio", "https://aistudio.google.com/app/prompts/new_chat"],
      ["kimi", "Kimi", "https://www.kimi.ai/chat/example"],
      ["notebooklm", "NotebookLM", "https://notebook.google.com/notebook/example"],
      ["microsoft-copilot", "Microsoft Copilot", "https://copilot.com/chat/conversation/example"],
      ["perplexity", "Perplexity", "https://www.perplexity.ai/session/example"],
      ["github-copilot", "GitHub Copilot", "https://github.com/copilot"],
      ["microsoft-copilot", "Microsoft Copilot", "https://copilot.microsoft.com/chats/abc123"],
      ["qianwen", "Qwen", "https://chat.qwen.ai/c/369280c9-2fe8-4b8f-8d26-c66156cc5a46"]
    ] as const;

    for (const [site, label, url] of supported) {
      expect(capturePayloadToImportBatch({
        ...payload,
        site,
        sourceId: `browser-extension-${site}`,
        sourceLabel: label,
        url
      }).sourceId).toBe(`browser-extension-${site}`);
    }
  });

  test("retains only validated Genspark routing fields across the native protocol", () => {
    const id = "12345678-1234-4321-a123-123456789abc";
    const host = "https://www.genspark.ai";
    const channel = "/genteam/genspark/channel/ch_123";
    const project = "/agents?id=" + id;
    const sample = { ...payload, site: "genspark", sourceId: "browser-extension-genspark", sourceLabel: "Genspark" };
    for (const path of [project, channel, channel + "?thread=ch_456"]) {
      const url = host + path + (path.includes("?") ? "&" : "?") + "token=private#secret";
      const request = decodeNativeMessage(encodeNativeMessage({ type: "import", protocolVersion: 1, payload: { ...sample, url } }));
      if (request.type !== "import") throw Error("Expected import");
      expect(request.payload.url).toBe(host + path);
      expect(capturePayloadToImportBatch(request.payload).conversations[0]?.metadata?.url).toBe(host + path);
    }
    for (const url of [host + "/agents", host + project + "&id=" + id, host + channel + "?thread=../bad",
      host + channel + "?thread=ch_one&thread=ch_two", "https://other.www.genspark.ai" + project]) {
      expect(() => parseNativeRequest({ type: "import", protocolVersion: 1, payload: { ...sample, url } })).toThrow();
    }
  });

  test("accepts a full extension segment with a bounded native request and response", () => {
    const message = { ...payload.messages[0]!, text: "长".repeat(660000) };
    const request = { type: "import" as const, protocolVersion: 1 as const, payload: { ...payload, messages: [message] } };
    const framed = encodeNativeMessage(request);
    const result = decodeNativeMessage(framed);
    expect(result.type === "import" && result.payload.messages[0]?.text.length).toBe(message.text.length);
    expect(() => decodeNativeMessage(new Uint8Array([1, 0, 48, 0]))).toThrow("too large");
    expect(() => encodeNativeMessage({ type: "health", protocolVersion: 1, ok: true, version: "x".repeat(1024 * 1024) })).toThrow("too large");
  });

  test("native validation consumes the canonical browser site contract", () => {
    expect(browserSites.map((site) => site.id)).toContain("chatgpt");
    for (const site of browserSites) {
      const host = site.hosts[0]!;
      const validPath = validPathExample(site.id);
      expect(capturePayloadToImportBatch({
        ...payload,
        site: site.id,
        sourceId: site.sourceId,
        sourceLabel: site.sourceLabel,
        url: `https://${host}${validPath}`
      }).sourceId).toBe(site.sourceId);
    }
  });

  test("rejects unsupported paths for newly supported browser capture sources", () => {
    const blocked = [
      ["perplexity", "Perplexity", "https://www.perplexity.ai/"],
      ["notebooklm", "NotebookLM", "https://notebooklm.google.com/"],
      ["google-ai-studio", "Google AI Studio", "https://aistudio.google.com/"],
      ["github-copilot", "GitHub Copilot", "https://github.com/features/copilot"],
      ["microsoft-copilot", "Microsoft Copilot", "https://copilot.microsoft.com/images/create"]
    ] as const;

    for (const [site, label, url] of blocked) {
      expect(() => capturePayloadToImportBatch({
        ...payload,
        site,
        sourceId: `browser-extension-${site}`,
        sourceLabel: label,
        url
      }), site).toThrow("not supported");
    }
  });

  test("validates native protocol payload shape at the parse boundary", () => {
    expect(() => decodeNativeMessage(new Uint8Array([1, 0, 0]))).toThrow("length prefix");
    expect(() => decodeNativeMessage(new Uint8Array([10, 0, 0, 0, 123]))).toThrow("ended before");
    expect(() => parseNativeRequest({ type: "import", protocolVersion: 1, payload: { ...payload, messages: "nope" } }))
      .toThrow("messages");
    expect(() => parseNativeRequest({
      type: "import",
      protocolVersion: 1,
      payload: { ...payload, messages: [{ ...payload.messages[0], role: "owner" }] }
    })).toThrow("role");
    expect(() => parseNativeRequest({
      type: "import",
      protocolVersion: 1,
      payload: { ...payload, updatedAt: "not-a-date" }
    })).toThrow("updatedAt");
  });

  test("parses and sanitizes native message metadata at the protocol boundary", () => {
    const parsed = parseNativeRequest({
      type: "import",
      protocolVersion: 1,
      payload: {
        ...payload,
        messages: [{
          ...payload.messages[1],
          text: "Unsafe ![inline](data:image/png;base64,secret)",
          modelId: " gpt-5 ",
          attachments: [{
            id: "attachment-1",
            name: "notes.md",
            mimeType: "text/markdown",
            sizeBytes: 42,
            url: "https://user:secret@example.com/notes.md?token=secret#frag",
            width: 640,
            height: 480,
            source: "chatgpt"
          }],
          citations: [
            { title: "Docs", url: "https://user:secret@example.com/docs?token=secret#frag", source: "chatgpt" },
            { title: "Bad", url: "javascript:alert(1)", source: "chatgpt" }
          ],
          media: [
            {
              type: "image",
              url: "https://example.com/image.png?signature=secret",
              description: "A generated chart",
              thumbnailUrl: "https://example.com/thumb.png?token=secret#frag",
              duration: "PT1M02S",
              views: 123,
              uploadedAt: "2026-01-01",
              source: "chatgpt"
            },
            { type: "video", title: "Untitled clip", source: "chatgpt" },
            { type: "image", url: "data:image/png;base64,abc", source: "chatgpt" }
          ]
        }]
      }
    });

    expect(parsed.type).toBe("import");
    if (parsed.type !== "import") return;
    expect(parsed.payload.url).toBe("https://chatgpt.com/c/conversation-1");
    expect(parsed.payload.messages[0]?.modelId).toBe("gpt-5");
    expect(parsed.payload.messages[0]?.text).toBe("Unsafe ![inline](#recallbase-image-unavailable)");
    expect(parsed.payload.messages[0]?.attachments).toEqual([{
      id: "attachment-1",
      name: "notes.md",
      mimeType: "text/markdown",
      source: "chatgpt",
      sizeBytes: 42,
      url: "https://example.com/notes.md",
      width: 640,
      height: 480
    }]);
    expect(parsed.payload.messages[0]?.citations).toEqual([{ title: "Docs", url: "https://example.com/docs", source: "chatgpt" }]);
    expect(parsed.payload.messages[0]?.media).toEqual([
      {
        type: "image",
        url: "https://example.com/image.png",
        description: "A generated chart",
        thumbnailUrl: "https://example.com/thumb.png",
        duration: "PT1M02S",
        views: 123,
        uploadedAt: "2026-01-01",
        source: "chatgpt"
      },
      { type: "video", title: "Untitled clip", source: "chatgpt" }
    ]);
  });

  test("isolates interleaved pending snapshot revisions and evicts expired or excess staged groups", () => {
    const db = new LocalDatabase();
    const makeBatch = (base: string, revision: string, count: number, part: number, text: string) =>
      capturePayloadToImportBatch({
        ...payload,
        upstreamConversationId: count === 1 ? base : `${base}#part:${part}`,
        captureSignature: `${revision}-${base}-${part}`,
        snapshot: { revision, count },
        messages: [{ ...payload.messages[0]!, text }]
      });

    // Interleave revA (2 parts) and revB (3 parts) for the same conversation.
    db.importBrowserSnapshot(makeBatch("chat-1", "reva", 2, 1, "alpha part 1"), { count: 2, revision: "reva" }, { nowMs: 1_000 });
    db.importBrowserSnapshot(makeBatch("chat-1", "revb", 3, 1, "beta part 1"), { count: 3, revision: "revb" }, { nowMs: 2_000 });
    db.importBrowserSnapshot(makeBatch("chat-1", "reva", 2, 2, "alpha part 2"), { count: 2, revision: "reva" }, { nowMs: 3_000 });
    expect(db.search("alpha part 1")).toHaveLength(1);
    expect(db.search("alpha part 2")).toHaveLength(1);

    // revB's first part survived revA's publication and finishes cleanly.
    db.importBrowserSnapshot(makeBatch("chat-1", "revb", 3, 2, "beta part 2"), { count: 3, revision: "revb" }, { nowMs: 4_000 });
    db.importBrowserSnapshot(makeBatch("chat-1", "revb", 3, 3, "beta part 3"), { count: 3, revision: "revb" }, { nowMs: 5_000 });
    expect(db.search("alpha part 1")).toHaveLength(0);
    expect(db.search("beta part 3")).toHaveLength(1);

    // Excess staged groups (> 4) evict the oldest abandoned group.
    for (let i = 1; i <= 5; i += 1) {
      db.importBrowserSnapshot(
        makeBatch(`stale-${i}`, `rev${i}`, 2, 1, `stale ${i}`),
        { count: 2, revision: `rev${i}` },
        { nowMs: 10_000 + i * 1_000 }
      );
    }
    const groupsAfterCap = db.db.query("SELECT DISTINCT base_id FROM pending_browser_parts ORDER BY base_id").all() as Array<{ base_id: string }>;
    expect(groupsAfterCap.map((row) => row.base_id)).toEqual(["stale-2", "stale-3", "stale-4", "stale-5"]);

    // TTL expiration (> 10 min) prunes old staged groups on the next staged write.
    db.importBrowserSnapshot(
      makeBatch("fresh-1", "revfresh", 2, 1, "fresh 1"),
      { count: 2, revision: "revfresh" },
      { nowMs: 10_000 + 15 * 60 * 1000 }
    );
    const groupsAfterTtl = db.db.query("SELECT DISTINCT base_id FROM pending_browser_parts").all() as Array<{ base_id: string }>;
    expect(groupsAfterTtl.map((row) => row.base_id)).toEqual(["fresh-1"]);
    db.close();
  });

  test("cleans legacy Perplexity session aliases on 1-to-N snapshot expansion", () => {
    const db = new LocalDatabase();
    const perplexityBase = {
      ...payload,
      site: "perplexity",
      sourceId: "browser-extension-perplexity",
      sourceLabel: "Perplexity",
      url: "https://www.perplexity.ai/session/abc123"
    };
    db.importBatch(capturePayloadToImportBatch({
      ...perplexityBase,
      upstreamConversationId: "session_abc123",
      captureSignature: "legacy-single",
      messages: [{ ...payload.messages[0]!, text: "legacy single text" }]
    }));
    expect(db.search("legacy single text")).toHaveLength(1);

    for (const part of [1, 2]) {
      const snapshot = { count: 2, revision: "exp2" };
      db.importBrowserSnapshot(capturePayloadToImportBatch({
        ...perplexityBase,
        upstreamConversationId: `abc123#part:${part}`,
        captureSignature: `exp2-${part}`,
        snapshot,
        messages: [{ ...payload.messages[0]!, text: `expanded part ${part}` }]
      }), snapshot);
    }
    expect(db.search("legacy single text")).toHaveLength(0);
    expect(db.search("expanded part 1")).toHaveLength(1);
    expect(db.search("expanded part 2")).toHaveLength(1);
    db.close();
  });

  test("preserves browserMessagesDigest across title override and uses fast-path for single-part snapshots", () => {
    const db = new LocalDatabase();
    db.db.run("CREATE TEMP TABLE writes (n INTEGER)");
    db.db.run("CREATE TEMP TRIGGER count_writes AFTER INSERT ON messages BEGIN INSERT INTO writes VALUES (1); END");
    const writes = () => (db.db.query("SELECT count(*) AS n FROM writes").get() as { n: number }).n;

    const sendSingle = (revision: string, sig: string, title: string, text: string) => {
      const snapshot = { count: 1, revision };
      db.importBrowserSnapshot(capturePayloadToImportBatch({
        ...payload,
        title,
        captureSignature: sig,
        snapshot,
        messages: [{ ...payload.messages[0]!, text }]
      }), snapshot);
    };

    sendSingle("r1", "sig-r1", "Original Title", "same content");
    expect(writes()).toBe(1);
    // Identical signature + title is a no-op.
    sendSingle("r1", "sig-r1", "Original Title", "same content");
    expect(writes()).toBe(1);
    // Title override with same signature updates title and preserves browserMessagesDigest.
    sendSingle("r1", "sig-r1", "Renamed Title", "same content");
    expect(writes()).toBe(2);
    expect(db.search("Renamed Title")).toHaveLength(1);
    // Subsequent revision with new signature + same renamed title + same messages hits digest fast-path (0 message writes).
    sendSingle("r2", "sig-r2", "Renamed Title", "same content");
    expect(writes()).toBe(2);
    db.close();
  });

  test("classifies protocol vs store errors, avoids duplicate diagnostics, and preserves attachment origin and citation fields", async () => {
    const db = new LocalDatabase();
    const context = { flags: { json: true, force: false, dbPath: ":memory:", roots: [], sourceIds: [] }, db };

    // Always validates through parseNativeRequest (never bypassed by isNativeRequest).
    const invalidSnapshot = await handleExtensionHostRequest(context, {
      type: "import",
      protocolVersion: 1,
      payload: { ...payload, messages: [], snapshot: { revision: "bad-rev!", count: 1 } }
    });
    expect(invalidSnapshot).toMatchObject({ ok: false, type: "error", error: { code: "protocol_error" } });

    // Diagnostics counted once, attachment origin + citation type/matchedText preserved, invalid attachment URL stripped without dropping attachment.
    const imported = await handleExtensionHostRequest(context, {
      type: "import",
      protocolVersion: 1,
      payload: {
        ...payload,
        diagnostics: [{ severity: "info", code: "capture_note", message: "Note" }],
        messages: [{
          ...payload.messages[1]!,
          attachments: [{
            id: "att-origin",
            name: "report.pdf",
            mimeType: "application/pdf",
            origin: "uploaded",
            url: "javascript:alert(1)"
          }],
          citations: [{
            title: "Spec",
            url: "https://example.com/spec?secret=1",
            source: "web",
            type: "web_result",
            matchedText: "[1]"
          }]
        }]
      }
    });
    expect(imported).toMatchObject({ ok: true, type: "import", result: { diagnostics: 1 } });
    const opened = db.open(db.search("RecallBase")[0]!.id);
    if (!opened || opened === "ambiguous") throw new Error("Expected opened conversation");
    expect(opened.messages[0]?.attachments).toEqual([{
      id: "att-origin",
      name: "report.pdf",
      mimeType: "application/pdf",
      origin: "uploaded"
    }]);
    expect(opened.messages[0]?.citations).toEqual([{
      title: "Spec",
      url: "https://example.com/spec",
      source: "web",
      type: "web_result",
      matchedText: "[1]"
    }]);

    // Store failure after passing validation returns retryable store_error.
    db.close();
    const storeFailure = await handleExtensionHostRequest(context, {
      type: "import",
      protocolVersion: 1,
      payload
    });
    expect(storeFailure).toMatchObject({ ok: false, type: "error", error: { code: "store_error" } });
  });

  test("rejects direct importBrowserSnapshot calls with invalid revision, empty messages, or non-info diagnostics", () => {
    const db = new LocalDatabase();
    const baseBatch = capturePayloadToImportBatch({
      ...payload,
      snapshot: { revision: "rev1", count: 1 }
    });
    expect(() => db.importBrowserSnapshot(baseBatch, { count: 1, revision: "bad-rev" })).toThrow();
    expect(() => db.importBrowserSnapshot({
      ...baseBatch,
      conversations: [{ ...baseBatch.conversations[0]!, messages: [] }]
    }, { count: 1, revision: "rev1" })).toThrow();
    expect(() => db.importBrowserSnapshot({
      ...baseBatch,
      diagnostics: [{ severity: "warning", code: "partial", message: "incomplete" }]
    }, { count: 1, revision: "rev1" })).toThrow();
    db.close();
  });

  test("migrates legacy 5-column pending_browser_parts table to isolated revision schema", async () => {
    const { Database } = await import("bun:sqlite");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "recallbase-migrate-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const raw = new Database(dbPath, { create: true });
      raw.run(`
        CREATE TABLE pending_browser_parts (
          source_id TEXT NOT NULL,
          base_id TEXT NOT NULL,
          revision TEXT NOT NULL,
          part INTEGER NOT NULL,
          content TEXT NOT NULL,
          PRIMARY KEY (source_id, base_id, part)
        )
      `);
      raw.run("INSERT INTO pending_browser_parts VALUES ('browser-extension-chatgpt', 'c1', 'old', 1, '{}')");
      raw.close();

      const db = new LocalDatabase(dbPath);
      const cols = db.db.query("PRAGMA table_info(pending_browser_parts)").all() as Array<{ name: string; pk: number }>;
      expect(cols.map((col) => col.name)).toEqual(["source_id", "base_id", "revision", "part_count", "part", "staged_at", "content"]);
      expect(cols.filter((col) => col.pk > 0).map((col) => col.name)).toEqual(["source_id", "base_id", "revision", "part"]);
      expect(db.db.query("SELECT count(*) AS n FROM pending_browser_parts").get()).toEqual({ n: 0 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function validPathExample(siteId: string): string {
  switch (siteId) {
    case "chatgpt":
      return "/c/conversation-1";
    case "claude":
      return "/chat/conversation-1";
    case "gemini":
      return "/app/conversation-1";
    case "deepseek":
      return "/a/chat/s/conversation-1";
    case "kimi":
      return "/chat/conversation-1";
    case "qianwen":
      return "/chat/abcdef123456";
    case "doubao":
      return "/chat/conversation-1";
    case "yuanbao":
      return "/chat/app/conversation-1";
    case "grok":
      return "/chat/conversation-1";
    case "perplexity":
      return "/search/what-is-recallbase";
    case "notebooklm":
      return "/notebook/conversation-1";
    case "google-ai-studio":
      return "/app/prompts/conversation-1";
    case "genspark":
      return "/agents?id=12345678-1234-4321-a123-123456789abc";
    case "github-copilot":
      return "/copilot";
    case "microsoft-copilot":
      return "/chats/conversation-1";
    default:
      throw new Error(`Missing valid path example for ${siteId}.`);
  }
}
