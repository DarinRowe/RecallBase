import { describe, expect, test } from "bun:test";
// @ts-ignore Zero-dependency ESM script executed directly by Node in CI before Bun setup.
import { classifyChangedFiles } from "../../scripts/ci-classify.mjs";

describe("CI change classifier", () => {
  test("marks docs-only pull requests as docs mode", () => {
    expect(classifyChangedFiles(["README.md", "CHANGELOG.md", "docs/cli/README.md"], "pull_request")).toMatchObject({
      mode: "docs"
    });
    expect(classifyChangedFiles(["docs/backlinks/facts.yaml", "CONTRIBUTING.md", "LICENSE"], "pull_request")).toMatchObject({
      mode: "docs"
    });
  });

  test("always runs full suite on non-PR events even for docs-only files", () => {
    expect(classifyChangedFiles(["README.md"], "push")).toMatchObject({ mode: "full" });
    expect(classifyChangedFiles(["docs/cli/README.md"], "workflow_dispatch")).toMatchObject({ mode: "full" });
    expect(classifyChangedFiles(["docs/cli/README.md"], "merge_group")).toMatchObject({ mode: "full" });
  });

  test("falls back to full suite on workflow, lockfile, skill, code, empty, and unknown paths", () => {
    const fullPaths = [
      ".github/workflows/ci.yml",
      "bun.lock",
      "package.json",
      "tsconfig.base.json",
      "skills/recallbase/SKILL.md",
      "distributions/recallbase/SKILL.md",
      "scripts/ci-classify.mjs",
      "apps/cli/src/cli.ts",
      "packages/core/src/index.ts",
      "tests/packaging/cli-binary-smoke.test.ts",
      "docs/example-script.ts",
      "unrecognized-top-level-file.txt"
    ];

    for (const file of fullPaths) {
      expect(classifyChangedFiles(["README.md", file], "pull_request")).toMatchObject({ mode: "full" });
    }
    expect(classifyChangedFiles([], "pull_request")).toMatchObject({ mode: "full" });
  });
});
