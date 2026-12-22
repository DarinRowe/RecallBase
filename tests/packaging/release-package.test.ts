import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  packageRelease,
  parsePackageReleaseOptions,
  releaseArtifactNames,
  releaseVersion
} from "../../scripts/package-release";
import { renderReleaseNotes } from "../../scripts/release-notes";

describe("release packaging metadata", () => {
  test("defaults to the package version for stable release artifacts", () => {
    expect(releaseVersion("0.1.0", parsePackageReleaseOptions([]))).toBe("v0.1.0");
  });

  test("creates timestamped test release versions", () => {
    const version = releaseVersion("0.1.0", parsePackageReleaseOptions(["--test"]), new Date("2026-05-22T09:07:00-07:00"));

    expect(version).toBe("v0.1.0-test.202605221607");
  });

  test("uses explicit artifact names for CLI packages", () => {
    expect(releaseArtifactNames("v0.1.0-test.1")).toMatchObject({
      cli: expect.stringMatching(/^recallbase-.+-v0\.1\.0-test\.1\.tar\.gz$/)
    });
  });

  test("renders stable release changes from the exact changelog version", () => {
    const notes = renderReleaseNotes({
      version: "v0.1.7",
      channel: "stable",
      changelog: `# Changelog

## [Unreleased]

- Not released yet.

## [0.1.7] - 2026-08-21

### Added

- Added Pi support.

## [0.1.6] - 2026-08-20

- Previous release.
`
    });

    expect(notes).toContain("## What's changed\n\n### Added\n\n- Added Pi support.");
    expect(notes).not.toContain("Not released yet");
    expect(notes).not.toContain("Previous release");
    expect(notes).toContain("## Install CLI");
  });

  test("rejects stable releases without matching non-empty changelog entries", () => {
    expect(() => renderReleaseNotes({ version: "v0.1.7", channel: "stable" }))
      .toThrow("Stable release v0.1.7 requires CHANGELOG.md");

    expect(() => renderReleaseNotes({
      version: "v0.1.7",
      channel: "stable",
      changelog: "## [0.1.6]\n\n- Previous release.\n"
    })).toThrow("missing a ## [0.1.7] release entry");

    expect(() => renderReleaseNotes({
      version: "v0.1.7",
      channel: "stable",
      changelog: "## [0.1.7]\n\n## [0.1.6]\n\n- Previous release.\n"
    })).toThrow("release entry ## [0.1.7] is empty");
  });

  test("renders test release notes without a stable changelog entry", () => {
    const notes = renderReleaseNotes({ version: "v0.1.7-test.1", channel: "test" });

    expect(notes).toContain("Test release for CLI dogfooding.");
    expect(notes).not.toContain("## What's changed");
  });

  test("packages CLI tarball, checksums, manifest, and release notes", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "recallbase-release-"));
    const artifactsRoot = join(rootDir, ".artifacts", "release");
    await writeFile(join(rootDir, "package.json"), JSON.stringify({ version: "0.1.0" }));
    await mkdir(join(rootDir, "scripts"));
    await writeFile(join(rootDir, "scripts", "install-linux.sh"), "#!/usr/bin/env bash\necho install\n");

    const commands: string[] = [];
    const releaseDir = await packageRelease(parsePackageReleaseOptions(["--test"]), {
      rootDir,
      artifactsRoot,
      now: new Date("2026-05-22T09:07:00-07:00"),
      run: async (command) => {
        commands.push(command.join(" "));
        const outdir = command.find((part) => part.startsWith("--outdir="))?.slice("--outdir=".length);
        const outfile = command.find((part) => part.startsWith("--outfile="))?.slice("--outfile=".length);
        if (!outdir || !outfile) throw new Error(`missing CLI output options: ${command.join(" ")}`);
        await mkdir(outdir, { recursive: true });
        await writeFile(outfile, "cli binary");
      }
    });

    expect(commands).toEqual([expect.stringContaining("bun run package:cli -- --target=")]);
    const releaseEntries = (await readdir(releaseDir)).sort();
    const cliName = releaseEntries.find((entry) => entry.startsWith("recallbase-") && entry.endsWith(".tar.gz"));
    if (!cliName) throw new Error("expected CLI tarball in release output");
    expect(releaseEntries).toEqual([
      "checksums.sha256",
      "install-linux.sh",
      "manifest.json",
      cliName,
      "release-notes.md"
    ].sort());

    const manifest = JSON.parse(await readFile(join(releaseDir, "manifest.json"), "utf8"));
    const cliArchive = readSingleFileTarGz(await readFile(join(releaseDir, cliName)));

    expect(manifest.artifacts).toEqual([
      expect.objectContaining({ name: cliName, size: expect.any(Number), sha256: expect.any(String) })
    ]);
    expect(cliArchive).toEqual({ name: "rb", mtime: 0, payload: "cli binary" });
    const checksums = await readFile(join(releaseDir, "checksums.sha256"), "utf8");
    expect(checksums).toContain(`  ${cliName}\n`);
    expect(await readFile(join(releaseDir, "release-notes.md"), "utf8")).toContain("rb extension install-host");
    expect(await readFile(join(releaseDir, "install-linux.sh"), "utf8")).toContain("echo install");
  });

  test("assembles multi-target release assets from prebuilt native archives", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "recallbase-release-assemble-"));
    const artifactsRoot = join(rootDir, ".artifacts", "release");
    const prebuiltDir = join(rootDir, "prebuilt");
    await mkdir(join(rootDir, "scripts"), { recursive: true });
    await mkdir(prebuiltDir, { recursive: true });
    await writeFile(join(rootDir, "package.json"), JSON.stringify({ version: "0.1.9" }));
    await writeFile(join(rootDir, "scripts", "install-linux.sh"), "#!/usr/bin/env bash\necho install\n");
    await writeFile(join(rootDir, "CHANGELOG.md"), "# Changelog\n\n## [0.1.9] - 2026-12-21\n\n### Changed\n\n- AOT binaries.\n");
    await writeFile(join(prebuiltDir, "recallbase-aarch64-apple-darwin-v0.1.9.tar.gz"), "arm64-archive");
    await writeFile(join(prebuiltDir, "recallbase-x86_64-unknown-linux-gnu-v0.1.9.tar.gz"), "linux-archive");

    let runCalls = 0;
    const releaseDir = await packageRelease(
      parsePackageReleaseOptions([
        "--version=v0.1.9",
        "--cli-targets=darwin-arm64,linux-x64",
        `--from-archives=${prebuiltDir}`
      ]),
      {
        rootDir,
        artifactsRoot,
        run: () => {
          runCalls += 1;
        }
      }
    );

    expect(runCalls).toBe(0);
    const manifest = JSON.parse(await readFile(join(releaseDir, "manifest.json"), "utf8"));
    expect(manifest.artifacts.map((item: { name: string }) => item.name)).toEqual([
      "recallbase-aarch64-apple-darwin-v0.1.9.tar.gz",
      "recallbase-x86_64-unknown-linux-gnu-v0.1.9.tar.gz"
    ]);
    const checksums = await readFile(join(releaseDir, "checksums.sha256"), "utf8");
    expect(checksums).toContain("recallbase-aarch64-apple-darwin-v0.1.9.tar.gz");
    expect(checksums).toContain("recallbase-x86_64-unknown-linux-gnu-v0.1.9.tar.gz");
  });

  test("fails assembly when a requested prebuilt archive is missing", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "recallbase-release-missing-"));
    const prebuiltDir = join(rootDir, "prebuilt");
    await mkdir(join(rootDir, "scripts"), { recursive: true });
    await mkdir(prebuiltDir, { recursive: true });
    await writeFile(join(rootDir, "package.json"), JSON.stringify({ version: "0.1.9" }));
    await writeFile(join(rootDir, "scripts", "install-linux.sh"), "#!/usr/bin/env bash\n");

    await expect(
      packageRelease(
        parsePackageReleaseOptions(["--test", "--cli-targets=darwin-arm64", `--from-archives=${prebuiltDir}`]),
        { rootDir, artifactsRoot: join(rootDir, ".artifacts", "release") }
      )
    ).rejects.toThrow("Missing prebuilt release archive for darwin-arm64");
  });
});

function readSingleFileTarGz(archive: Buffer): { name: string; mtime: number; payload: string } {
  const tar = gunzipSync(archive);
  const name = tar.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
  const size = parseInt(tar.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
  const mtime = parseInt(tar.subarray(136, 148).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
  const payload = tar.subarray(512, 512 + size).toString("utf8");
  const secondHeader = tar.subarray(512 + Math.ceil(size / 512) * 512, 512 + Math.ceil(size / 512) * 512 + 512);

  expect(secondHeader.every((byte) => byte === 0)).toBe(true);
  return { name, mtime, payload };
}
