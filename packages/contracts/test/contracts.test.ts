import { describe, expect, test } from "bun:test";
import {
  browserContentScriptMatches,
  browserHostPermissionPatterns,
  browserSiteIds,
  browserSites,
  conversationUri,
  EXTENSION_DEBUG_SCHEMA_VERSION,
  err,
  extensionDebugTraceCategories,
  extensionDebugTraceContexts,
  extensionDebugTraceStatuses,
  findBrowserSiteForCapture,
  ok,
  type ConversationDetail,
  type ExtensionDebugReport,
  type SearchResult,
  type SourcesResult,
  type TodayResult
} from "../src/index";

describe("contract envelopes", () => {
  test("exports stable success, empty, and error envelopes", () => {
    const result = ok<TodayResult>("today", {
      date: "2026-05-21",
      summary: "No imported sessions yet.",
      keySessions: [],
      continuationHints: [],
      sourceCoverage: []
    });

    expect(result.ok).toBe(true);
    expect(result.meta.schemaVersion).toBe(1);
    expect(result.data.keySessions).toEqual([]);

    const failed = err("search", {
      code: "invalid_arguments",
      message: "Query is required."
    });

    expect(failed.ok).toBe(false);
    expect(failed.error.code).toBe("invalid_arguments");
  });

  test("keeps required JSON fields for today, search, open, and sources", () => {
    const today = ok<TodayResult>("today", {
      date: "2026-05-21",
      summary: "1 session imported.",
      keySessions: [],
      continuationHints: ["Run rb open abc123"],
      sourceCoverage: []
    });
    const search = ok<SearchResult>("search", {
      query: "sync",
      filters: { limit: 10 },
      results: [{
        id: "conv_1",
        sourceId: "codex",
        sourceLabel: "Codex",
        title: "Search contract",
        startedAt: "2026-05-21T10:00:00.000Z",
        updatedAt: "2026-05-21T10:00:00.000Z",
        messageCount: 1,
        score: 1,
        uri: conversationUri("conv_1")
      }],
      sourceCoverage: []
    });
    const sources = ok<SourcesResult>("sources", { sources: [] });
    const open = ok<ConversationDetail>("open", {
      id: "conv_1",
      sourceId: "codex",
      sourceLabel: "Codex",
      title: "Open contract",
      startedAt: "2026-05-21T10:00:00.000Z",
      updatedAt: "2026-05-21T10:00:00.000Z",
      messageCount: 1,
      messages: [{ id: "msg_1", role: "user", createdAt: "2026-05-21T10:00:00.000Z", text: "hello" }],
      rawEvidenceRefs: [],
      diagnostics: []
    });

    expect(Object.keys(today.data)).toEqual([
      "date",
      "summary",
      "keySessions",
      "continuationHints",
      "sourceCoverage"
    ]);
    expect(Object.keys(search.data)).toEqual(["query", "filters", "results", "sourceCoverage"]);
    expect(search.data.results[0]?.uri).toBe("recallbase:conversation/conv_1");
    expect(Object.keys(open.data)).toEqual([
      "id",
      "sourceId",
      "sourceLabel",
      "title",
      "startedAt",
      "updatedAt",
      "messageCount",
      "messages",
      "rawEvidenceRefs",
      "diagnostics"
    ]);
    expect(Object.keys(sources.data)).toEqual(["sources"]);
  });
});

describe("extension debug contract", () => {
  test("keeps required debug report fields stable for AI diagnostics", () => {
    const report: ExtensionDebugReport = {
      schemaVersion: EXTENSION_DEBUG_SCHEMA_VERSION,
      generatedAt: "2026-05-26T10:00:00.000Z",
      extensionVersion: "0.1.0",
      browser: {
        target: "chrome",
        context: "background"
      },
      events: [],
      captureSummaries: [],
      captureStorage: {},
      bridge: { state: "missing" },
      classifications: [],
      redactions: {
        total: 0,
        byReason: {}
      },
      storage: {
        enabled: true,
        retainedEvents: 0,
        droppedEvents: 0,
        maxEvents: 300
      }
    };

    expect(Object.keys(report)).toEqual([
      "schemaVersion",
      "generatedAt",
      "extensionVersion",
      "browser",
      "events",
      "captureSummaries",
      "captureStorage",
      "bridge",
      "classifications",
      "redactions",
      "storage"
    ]);
    expect(Object.keys(report.storage)).toEqual([
      "enabled",
      "retainedEvents",
      "droppedEvents",
      "maxEvents"
    ]);
    expect(extensionDebugTraceContexts).toContain("content");
    expect(extensionDebugTraceCategories).toContain("site-api");
    expect(extensionDebugTraceStatuses).toContain("failure");
  });
});

describe("browser site contract", () => {
  test("keeps one canonical browser site registry for extension and native-host consumers", () => {
    expect(browserSiteIds).toEqual([
      "chatgpt",
      "claude",
      "gemini",
      "deepseek",
      "kimi",
      "qianwen",
      "doubao",
      "yuanbao",
      "grok",
      "perplexity",
      "notebooklm",
      "google-ai-studio",
      "genspark",
      "github-copilot",
      "microsoft-copilot"
    ]);
    expect(browserSites.every((site) => site.sourceId === `browser-extension-${site.id}`)).toBe(true);
  });

  test("derives manifest patterns from the browser site registry", () => {
    expect(browserHostPermissionPatterns()).toContain("https://github.com/*");
    expect(browserHostPermissionPatterns()).toContain("https://*.oaiusercontent.com/*");
    expect(browserHostPermissionPatterns()).toContain("https://oaidalleapiprodscus.blob.core.windows.net/*");
    expect(browserHostPermissionPatterns()).toContain("https://claude.ai/api/organizations/*/files/*");
    expect(browserHostPermissionPatterns()).toContain("https://copilot.microsoft.com/images/*");
    expect(browserHostPermissionPatterns()).toContain("https://copilot.microsoft.com/th/id/*");
    expect(browserHostPermissionPatterns()).toContain("https://lh3.googleusercontent.com/*");
    expect(browserHostPermissionPatterns()).toContain("https://lh3.google.com/rd-gg/*");
    expect(browserHostPermissionPatterns()).toContain("https://chat.qwen.ai/*");
    expect(browserHostPermissionPatterns()).toContain("https://workspace-zb-cdn.qianwen.com/*");
    expect(browserHostPermissionPatterns()).toContain("https://cdn.qwenlm.ai/*");
    expect(browserHostPermissionPatterns()).toContain("https://p3-flow-imagex-sign.byteimg.com/*");
    expect(browserContentScriptMatches()).toContain("https://github.com/copilot*");
    expect(browserContentScriptMatches()).not.toContain("https://*.oaiusercontent.com/*");
    expect(browserContentScriptMatches()).not.toContain("https://oaidalleapiprodscus.blob.core.windows.net/*");
    expect(browserContentScriptMatches()).not.toContain("https://claude.ai/api/organizations/*/files/*");
    expect(browserContentScriptMatches()).not.toContain("https://copilot.microsoft.com/images/*");
    expect(browserContentScriptMatches()).not.toContain("https://copilot.microsoft.com/th/id/*");
    expect(browserContentScriptMatches()).not.toContain("https://lh3.googleusercontent.com/*");
    expect(browserContentScriptMatches()).not.toContain("https://lh3.google.com/rd-gg/*");
    expect(browserHostPermissionPatterns()).not.toContain("<all_urls>");
    expect(browserContentScriptMatches()).not.toContain("<all_urls>");
  });

  test("validates native-host capture identity and supported paths", () => {
    expect(findBrowserSiteForCapture({
      site: "perplexity",
      sourceId: "browser-extension-perplexity",
      sourceLabel: "Perplexity",
      url: "https://www.perplexity.ai/search/what-is-recallbase"
    })?.id).toBe("perplexity");
    expect(findBrowserSiteForCapture({
      site: "perplexity",
      sourceId: "browser-extension-perplexity",
      sourceLabel: "Perplexity",
      url: "https://www.perplexity.ai/"
    })).toBeUndefined();
    expect(findBrowserSiteForCapture({
      site: "perplexity",
      sourceId: "browser-extension-chatgpt",
      sourceLabel: "Perplexity",
      url: "https://www.perplexity.ai/search/what-is-recallbase"
    })).toBeUndefined();
    expect(findBrowserSiteForCapture({
      site: "chatgpt",
      sourceId: "browser-extension-chatgpt",
      sourceLabel: "ChatGPT",
      url: "https://chatgpt.com/g/g-custom-gpt/c/conversation-1"
    })?.id).toBe("chatgpt");
    expect(findBrowserSiteForCapture({
      site: "chatgpt",
      sourceId: "browser-extension-chatgpt",
      sourceLabel: "ChatGPT",
      url: "https://chatgpt.com/gg/conversation-1"
    })?.id).toBe("chatgpt");
  });

  test("accepts both regional and global Qwen capture URLs", () => {
    for (const url of [
      "https://www.qianwen.com/chat/4bc5ff1666094240ab18fac4e9ff8dbb",
      "https://chat.qwen.ai/c/369280c9-2fe8-4b8f-8d26-c66156cc5a46"
    ]) {
      expect(findBrowserSiteForCapture({
        site: "qianwen",
        sourceId: "browser-extension-qianwen",
        sourceLabel: "Qwen",
        url
      })?.id).toBe("qianwen");
    }
  });

  test("accepts copilot.com and copilot.cloud.microsoft conversation URLs while rejecting /chat/blocked", () => {
    for (const url of [
      "https://copilot.com/chat/conversation/5549871d-fb86-4ecb-9d93-53e00357bc77",
      "https://copilot.cloud.microsoft/chat/conversation/5549871d-fb86-4ecb-9d93-53e00357bc77"
    ]) {
      expect(findBrowserSiteForCapture({
        site: "microsoft-copilot",
        sourceId: "browser-extension-microsoft-copilot",
        sourceLabel: "Microsoft Copilot",
        url
      })?.id).toBe("microsoft-copilot");
    }
    expect(findBrowserSiteForCapture({
      site: "microsoft-copilot",
      sourceId: "browser-extension-microsoft-copilot",
      sourceLabel: "Microsoft Copilot",
      url: "https://copilot.cloud.microsoft/chat/blocked"
    })).toBeUndefined();
  });
});
