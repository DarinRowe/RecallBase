import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export type PackageCliOptions = {
  outDir: string;
  outfile: string;
  target?: string;
  aot: boolean;
};

export function parsePackageCliOptions(args: string[]): PackageCliOptions {
  const outDir = valueFor(args, "--outdir") ?? join(process.cwd(), "dist");
  const outfile = valueFor(args, "--outfile") ?? join(outDir, process.platform === "win32" ? "rb.exe" : "rb");
  const aot = !args.includes("--no-aot");
  return {
    outDir,
    outfile,
    target: valueFor(args, "--target"),
    aot
  };
}

export function hostBunTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): Bun.Build.CompileTarget | undefined {
  if (platform === "darwin" && arch === "arm64") return "bun-darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "bun-darwin-x64";
  if (platform === "linux" && arch === "arm64") return "bun-linux-arm64";
  if (platform === "linux" && arch === "x64") return "bun-linux-x64";
  if (platform === "win32" && arch === "x64") return "bun-windows-x64";
  return undefined;
}

export function assertSupportedCompileTarget(
  options: Pick<PackageCliOptions, "target" | "aot">,
  hostTarget = hostBunTarget()
): void {
  if (!options.aot || !options.target) return;
  if (hostTarget && options.target === hostTarget) return;
  throw new Error(
    `Bun 1.5 AOT compilation only builds for the host target (${hostTarget ?? `${process.platform}-${process.arch}`}). ` +
    `Build ${options.target} natively on that platform, or pass --no-aot to cross-compile a non-AOT executable.`
  );
}

function valueFor(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<void> {
  const options = parsePackageCliOptions(process.argv.slice(2));
  assertSupportedCompileTarget(options);

  const outDir = options.outDir;
  await mkdir(outDir, { recursive: true });
  await mkdir(dirname(options.outfile), { recursive: true });

  const result = await Bun.build({
    entrypoints: [join(process.cwd(), "apps/cli/src/cli.ts")],
    outdir: outDir,
    target: "bun",
    compile: {
      outfile: options.outfile,
      aot: options.aot,
      autoloadDotenv: false,
      autoloadBunfig: false,
      ...(options.target ? { target: options.target as Bun.Build.CompileTarget } : {})
    }
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }

  if (isMacTarget(options.target)) {
    if (process.platform !== "darwin") {
      throw new Error("macOS CLI artifacts must be packaged on macOS so their ad-hoc signature can be validated.");
    }

    const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", options.outfile], {
      stdout: "inherit",
      stderr: "inherit"
    });
    if (!sign.success) throw new Error(`Failed to ad-hoc sign ${options.outfile}.`);
  }

  console.log(options.outfile);
}

function isMacTarget(target?: string): boolean {
  return target ? target.startsWith("bun-darwin-") : process.platform === "darwin";
}

if (import.meta.main) {
  await main();
}
