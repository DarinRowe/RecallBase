import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSupportedCompileTarget,
  hostBunTarget,
  parsePackageCliOptions
} from "../../scripts/package-cli";

describe("CLI packaging smoke", () => {
  let defaultBinaryPath: string | undefined;

  async function ensureDefaultBinary(): Promise<string> {
    if (defaultBinaryPath && existsSync(defaultBinaryPath)) return defaultBinaryPath;
    const packageRun = Bun.spawn(["bun", "run", "scripts/package-cli.ts"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe"
    });
    const packageExit = await packageRun.exited;
    const binaryPath = (await new Response(packageRun.stdout).text()).trim().split("\n").at(-1) ?? "";
    expect(packageExit).toBe(0);
    expect(existsSync(binaryPath)).toBe(true);
    defaultBinaryPath = binaryPath;
    return binaryPath;
  }

  test("package script produces a CLI binary that starts", async () => {
    const binaryPath = await ensureDefaultBinary();

    if (process.platform === "darwin") {
      const verify = Bun.spawnSync(["codesign", "--verify", "--strict", binaryPath], {
        stdout: "pipe",
        stderr: "pipe"
      });
      expect(verify.success).toBe(true);
    }

    const helpRun = Bun.spawn([binaryPath, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(await helpRun.exited).toBe(0);
    expect(await new Response(helpRun.stdout).text()).toContain("RecallBase commands");
  });

  test("package script creates the explicit outfile parent directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "recallbase-cli-outfile-"));
    const outfile = join(root, "nested", "bin", process.platform === "win32" ? "rb.exe" : "rb");
    const packageRun = Bun.spawn(["bun", "run", "scripts/package-cli.ts", `--outfile=${outfile}`], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe"
    });

    expect(await packageRun.exited).toBe(0);
    expect(existsSync(outfile)).toBe(true);
  });

  test("compiled CLI ignores project-local Bun configuration", async () => {
    const binaryPath = await ensureDefaultBinary();
    const root = mkdtempSync(join(tmpdir(), "recallbase-cli-config-"));
    await Bun.write(join(root, ".env"), "RECALLBASE_DB=.\n");
    await Bun.write(join(root, "bunfig.toml"), "this is not valid TOML\n");

    const env = { ...process.env, HOME: root, USERPROFILE: root };
    delete env.RECALLBASE_DB;
    const sourcesRun = Bun.spawn([binaryPath, "sources", "--json"], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe"
    });

    expect(await sourcesRun.exited).toBe(0);
    expect(JSON.parse(await new Response(sourcesRun.stdout).text())).toMatchObject({ ok: true });

    const explicitDb = join(root, "explicit", "recallbase.sqlite");
    env.RECALLBASE_DB = explicitDb;
    const explicitEnvRun = Bun.spawn([binaryPath, "sources", "--json"], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe"
    });
    expect(await explicitEnvRun.exited).toBe(0);
    expect(existsSync(explicitDb)).toBe(true);
  });

  test("AOT packaging defaults to enabled and rejects non-host cross targets without --no-aot", () => {
    const defaultOptions = parsePackageCliOptions([]);
    expect(defaultOptions.aot).toBe(true);

    const noAotOptions = parsePackageCliOptions(["--no-aot", "--target=bun-linux-x64"]);
    expect(noAotOptions.aot).toBe(false);
    expect(() => assertSupportedCompileTarget(noAotOptions, "bun-darwin-arm64")).not.toThrow();

    expect(() => assertSupportedCompileTarget({ aot: true, target: "bun-darwin-arm64" }, "bun-darwin-arm64")).not.toThrow();
    expect(() => assertSupportedCompileTarget({ aot: true, target: "bun-linux-x64" }, "bun-darwin-arm64"))
      .toThrow("Bun 1.5 AOT compilation only builds for the host target");
    expect(hostBunTarget("darwin", "arm64")).toBe("bun-darwin-arm64");
    expect(hostBunTarget("win32", "x64")).toBe("bun-windows-x64");
  });
});
