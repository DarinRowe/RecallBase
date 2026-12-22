import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DOCS_ONLY_ROOT_FILES = new Set([
  "CHANGELOG.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "SECURITY.md"
]);

const DOCS_DIR_ALLOWED_EXTENSIONS = /\.(md|mdx|txt|ya?ml|png|jpe?g|svg|webp|gif)$/i;

/**
 * Classifies changed files for CI gating.
 * Fail-safe: non-PR events, empty lists, workflow/config/skill/lockfile changes,
 * and any unrecognized path always return mode "full".
 */
export function classifyChangedFiles(files, eventName = "pull_request") {
  if (eventName !== "pull_request") {
    return { mode: "full", reason: `event:${eventName}` };
  }

  const normalized = files
    .map((file) => file.trim().replaceAll("\\", "/"))
    .filter(Boolean);

  if (normalized.length === 0) {
    return { mode: "full", reason: "no-changed-files-detected" };
  }

  for (const file of normalized) {
    if (!isDocsOnlyPath(file)) {
      return { mode: "full", reason: `code-or-config:${file}` };
    }
  }

  return { mode: "docs", reason: `docs-only:${normalized.length}-files` };
}

export function isDocsOnlyPath(file) {
  if (DOCS_ONLY_ROOT_FILES.has(file)) return true;
  if (file.startsWith("docs/") && DOCS_DIR_ALLOWED_EXTENSIONS.test(file)) return true;
  return false;
}

function listChangedFiles(baseRef) {
  const output = execFileSync("git", ["diff", "--name-only", baseRef, "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  return output.split(/\r?\n/).filter(Boolean);
}

function main() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "pull_request";
  const baseRef = process.env.CI_CLASSIFY_BASE_REF ?? "HEAD^1";

  let result;
  if (eventName !== "pull_request") {
    result = classifyChangedFiles([], eventName);
  } else {
    try {
      result = classifyChangedFiles(listChangedFiles(baseRef), eventName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { mode: "full", reason: `git-diff-fallback:${message.split(/\r?\n/)[0]}` };
    }
  }

  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, `mode=${result.mode}\nreason=${result.reason}\n`);
  }
  console.log(`ci-classify: mode=${result.mode} (${result.reason})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
