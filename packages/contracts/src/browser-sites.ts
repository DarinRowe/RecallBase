export type BrowserSiteAdapterKind = "custom" | "configured";

export interface BrowserSiteContract {
  id: string;
  sourceId: string;
  sourceLabel: string;
  docsName: string;
  hosts: readonly string[];
  validPath: RegExp;
  conversationQuery?: (url: URL) => string | undefined;
  hostPermissionPatterns: readonly string[];
  assetHostPermissionPatterns: readonly string[];
  contentScriptMatches: readonly string[];
  adapterKind: BrowserSiteAdapterKind;
}

export interface BrowserSiteCaptureReference {
  site: string;
  sourceId: string;
  sourceLabel: string;
  url: string;
}

export const browserSites = [
  site("chatgpt", "ChatGPT", ["chatgpt.com", "chat.openai.com"], /^\/(c|share|g|gg)\//, {
    adapterKind: "custom",
    assetHostPermissionPatterns: [
      "https://*.oaiusercontent.com/*",
      "https://oaidalleapiprodscus.blob.core.windows.net/*",
      "https://chatgpt.com/backend-api/files/*",
      "https://chatgpt.com/backend-api/estuary/*"
    ],
    contentScriptMatches: ["https://chatgpt.com/*", "https://chat.openai.com/*"]
  }),
  site("claude", "Claude", ["claude.ai"], /^\/(?:chat\/.+|cowork\/cse_[A-Za-z0-9]+|code\/session_[A-Za-z0-9]+)\/?$/, {
    hostPermissionPatterns: ["https://claude.ai/*", "https://*.claudemcpcontent.com/*"],
    assetHostPermissionPatterns: ["https://claude.ai/api/organizations/*/files/*", "https://assets.claude.ai/*"],
    contentScriptMatches: ["https://claude.ai/*"]
  }),
  site("gemini", "Gemini", ["gemini.google.com"], /^\/(.+\/)?(app\/.+|gem\/.+\/.+)/, {
    assetHostPermissionPatterns: ["https://lh3.googleusercontent.com/*", "https://lh3.google.com/rd-gg/*"]
  }),
  site("deepseek", "DeepSeek", ["chat.deepseek.com"], /^\/a\/chat\/s\/[^/]+$/),
  site("kimi", "Kimi", ["kimi.com", "kimi.ai", "moonshot.cn"], /^\/chat\/[^/]+/, {
    hostPermissionPatterns: ["https://kimi.moonshot.cn/*", "https://kimi.com/*", "https://www.kimi.com/*", "https://kimi.ai/*", "https://www.kimi.ai/*"],
    contentScriptMatches: ["https://kimi.moonshot.cn/*", "https://kimi.com/*", "https://www.kimi.com/*", "https://kimi.ai/*", "https://www.kimi.ai/*"]
  }),
  site("qianwen", "Qwen", ["qianwen.com", "qwen.ai"], /^\/(?:chat\/[a-f0-9]+|c\/[a-f0-9-]+)$/, {
    docsName: "Qwen / 千问",
    hostPermissionPatterns: ["https://qianwen.com/*", "https://www.qianwen.com/*", "https://chat.qwen.ai/*"],
    assetHostPermissionPatterns: ["https://workspace-zb-cdn.qianwen.com/*", "https://cdn.qwenlm.ai/*"],
    contentScriptMatches: ["https://qianwen.com/*", "https://www.qianwen.com/*", "https://chat.qwen.ai/*"]
  }),
  site("doubao", "Doubao", ["doubao.com"], /^\/chat\/(?!local)[^/]+/, {
    docsName: "Doubao / 豆包",
    hostPermissionPatterns: ["https://doubao.com/*", "https://www.doubao.com/*"],
    assetHostPermissionPatterns: ["https://p3-flow-imagex-sign.byteimg.com/*", "https://p11-flow-imagex-sign.byteimg.com/*"],
    contentScriptMatches: ["https://doubao.com/*", "https://www.doubao.com/*"]
  }),
  site("yuanbao", "Tencent Yuanbao", ["yuanbao.tencent.com"], /^\/chat\/[^/]+\/[^/]+$/, {
    docsName: "Tencent Yuanbao / 腾讯元宝"
  }),
  site("grok", "Grok", ["grok.com"], /^(\/(chat|c)\/[^/]+|\/|\/imagine(?:\/post\/[^/]+)?\/?)$/, {
    assetHostPermissionPatterns: ["https://assets.grok.com/*"]
  }),
  site("perplexity", "Perplexity", ["perplexity.ai"], /^\/((?:search|session)\/[^/]+|spaces\/[^/]+\/(?:search|session)\/[^/]+)/, {
    adapterKind: "custom",
    assetHostPermissionPatterns: ["https://pplx-res.cloudinary.com/*", "https://assets.perplexity.ai/*", "https://user-gen-media-assets.s3.us-east-1.amazonaws.com/*"],
    hostPermissionPatterns: ["https://perplexity.ai/*", "https://www.perplexity.ai/*"],
    contentScriptMatches: ["https://perplexity.ai/*", "https://www.perplexity.ai/*"]
  }),
  site("notebooklm", "NotebookLM", ["notebooklm.google.com", "notebook.google.com"], /^\/notebook\/[^/]+/),
  site("google-ai-studio", "Google AI Studio", ["aistudio.google.com"], /^\/(app\/)?(u\/\d+\/)?prompts\/[^/]+/, {
    assetHostPermissionPatterns: ["https://lh3.googleusercontent.com/*"]
  }),
  site("genspark", "Genspark", ["www.genspark.ai"], /^\/(?:agents|genteam\/genspark\/channel\/ch_[a-zA-Z0-9_-]{1,128})\/?$/, {
    assetHostPermissionPatterns: ["https://www.genspark.ai/api/files/s/*"],
    conversationQuery(url) {
      if (url.origin !== "https://www.genspark.ai") return undefined;
      if (!url.pathname.startsWith("/agents")) {
        const threads = url.searchParams.getAll("thread");
        if (!threads.length) return "";
        return threads.length === 1 && /^ch_[a-zA-Z0-9_-]{1,128}$/.test(threads[0]!) ? `?thread=${threads[0]}` : undefined;
      }
      const ids = url.searchParams.getAll("id");
      return ids.length === 1 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ids[0]!) ? `?id=${ids[0]}` : undefined;
    }
  }),
  site("github-copilot", "GitHub Copilot", ["github.com"], /^\/copilot(?:\/.*)?$/, {
    hostPermissionPatterns: ["https://github.com/*"],
    contentScriptMatches: ["https://github.com/copilot*"]
  }),
  site("microsoft-copilot", "Microsoft Copilot", ["copilot.microsoft.com", "copilot.com", "copilot.cloud.microsoft"], /^\/($|chat\/conversation\/[^/]+|chats?\/(?!all(?:\/|$)|blocked(?:\/|$)|conversation(?:\/|$))[^/]+|threads?\/[^/]+)/, {
    assetHostPermissionPatterns: ["https://copilot.microsoft.com/images/*", "https://copilot.microsoft.com/th/id/*"]
  })
] as const satisfies readonly BrowserSiteContract[];

export type BrowserSiteId = (typeof browserSites)[number]["id"];

export const browserSiteIds = browserSites.map((item) => item.id);

export function browserSourceId(siteId: string): string {
  return `browser-extension-${siteId}`;
}

export function browserHostPermissionPatterns(): readonly string[] {
  return unique(browserSites.flatMap((item) => [...item.hostPermissionPatterns, ...item.assetHostPermissionPatterns]));
}

export function browserAssetHostPermissionPatterns(): readonly string[] {
  return unique(browserSites.flatMap((item) => item.assetHostPermissionPatterns));
}

export function browserContentScriptMatches(): readonly string[] {
  return unique(browserSites.flatMap((item) => item.contentScriptMatches));
}

export function findBrowserSiteById(siteId: string): BrowserSiteContract | undefined {
  return browserSites.find((item) => item.id === siteId);
}

export function findBrowserSiteForCapture(input: BrowserSiteCaptureReference): BrowserSiteContract | undefined {
  const url = parseHttpsUrl(input.url);
  return browserSites.find((item) =>
    item.id === input.site &&
    item.sourceId === input.sourceId &&
    item.sourceLabel === input.sourceLabel &&
    matchesBrowserSiteUrl(item, url)
  );
}

export function assertSupportedBrowserSiteCapture(input: BrowserSiteCaptureReference): void {
  if (!findBrowserSiteForCapture(input)) {
    throw new Error("Browser capture source is not supported.");
  }
}

export function matchesBrowserSiteUrl(siteContract: BrowserSiteContract, url: URL): boolean {
  return siteContract.hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)) &&
    siteContract.validPath.test(url.pathname) &&
    (!siteContract.conversationQuery || siteContract.conversationQuery(url) !== undefined);
}

export function parseBrowserSiteHttpsUrl(value: string): URL {
  return parseHttpsUrl(value);
}

function site(
  id: string,
  sourceLabel: string,
  hosts: readonly string[],
  validPath: RegExp,
  options: {
    docsName?: string;
    conversationQuery?: BrowserSiteContract["conversationQuery"];
    hostPermissionPatterns?: readonly string[];
    assetHostPermissionPatterns?: readonly string[];
    contentScriptMatches?: readonly string[];
    adapterKind?: BrowserSiteAdapterKind;
  } = {}
): BrowserSiteContract {
  const defaultPatterns = hosts.map((host) => `https://${host}/*`);
  return {
    id,
    sourceId: browserSourceId(id),
    sourceLabel,
    docsName: options.docsName ?? sourceLabel,
    hosts,
    validPath,
    ...(options.conversationQuery ? { conversationQuery: options.conversationQuery } : {}),
    hostPermissionPatterns: options.hostPermissionPatterns ?? defaultPatterns,
    assetHostPermissionPatterns: options.assetHostPermissionPatterns ?? [],
    contentScriptMatches: options.contentScriptMatches ?? options.hostPermissionPatterns ?? defaultPatterns,
    adapterKind: options.adapterKind ?? "configured"
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function parseHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Browser capture URL is invalid.");
  }
  if (url.protocol !== "https:") throw new Error("Browser capture URL must use HTTPS.");
  return url;
}
