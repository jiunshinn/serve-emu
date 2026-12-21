#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SCRCPY_SERVER_SHA256, SCRCPY_VERSION } from "./fetch-scrcpy.ts";

type CommandResult = { exitCode: number; stdout: string; stderr: string };
type PackReport = { filename: string; files: { path: string }[] };

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const npmExecutable = process.platform === "win32" ? "npm.cmd" : "npm";
const bunExecutable = process.execPath;

// The scrcpy server ships in the tarball: `prepack` fetches it and checks its
// SHA-256, so every pack (CI's included) contains the same verified file.
const VENDORED_SCRCPY_SERVER = `vendor/scrcpy-server-v${SCRCPY_VERSION}`;

const REQUIRED_PACKAGE_FILES = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "dist/ui/compact.html",
  "dist/ui/index.html",
  "package.json",
  "scripts/fetch-scrcpy.ts",
  "src/cli.ts",
  "docs/agent-workflows.md",
  "docs/examples/settings-apps.json",
  "native/host-encoder.swift",
  VENDORED_SCRCPY_SERVER,
  "vendor/tree-reader.dex",
] as const;

const UI_SOURCE_PREFIX = "src/ui/";

/**
 * Runtime files only: the UI ships as its build in dist/ui, and the only
 * script the CLI imports is fetch-scrcpy.ts. Anything else is a leak.
 */
function isAllowedPackageFile(path: string): boolean {
  if ((REQUIRED_PACKAGE_FILES as readonly string[]).includes(path)) return true;
  return path.startsWith("src/")
    ? !path.startsWith(UI_SOURCE_PREFIX)
    : path.startsWith("dist/ui/") || path.startsWith("docs/");
}

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function displayCommand(command: readonly string[]): string {
  return command.map((argument) => JSON.stringify(argument)).join(" ");
}

async function runCommand(
  command: string[],
  cwd: string,
  environment: Record<string, string | undefined> = process.env,
): Promise<CommandResult> {
  const child = Bun.spawn(command, { cwd, env: environment, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function runSuccessfully(command: string[], cwd: string): Promise<string> {
  const result = await runCommand(command, cwd);
  invariant(
    result.exitCode === 0,
    [`Command failed (${result.exitCode}): ${displayCommand(command)}`, result.stdout.trim(), result.stderr.trim()]
      .filter(Boolean)
      .join("\n"),
  );
  return result.stdout;
}

/** Runs `npm pack` with `args`, validates the report, and returns its manifest. */
async function pack(args: string[], directory: string, label: string): Promise<PackReport> {
  const output = await runSuccessfully(
    [npmExecutable, "pack", ...args, "--json", "--pack-destination", directory],
    packageRoot,
  );
  return parsePackReport(output, label);
}

function parsePackReport(output: string, label: string): PackReport {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch (error) {
    throw new Error(`${label} did not return valid JSON: ${String(error)}`);
  }
  invariant(Array.isArray(value) && value.length === 1, `${label} must describe exactly one package`);
  const [report] = value as Partial<PackReport>[];
  invariant(typeof report?.filename === "string", `${label} is missing its tarball filename`);
  invariant(Array.isArray(report.files), `${label} is missing its file manifest`);
  invariant(
    report.files.every(
      (file) => typeof file === "object" && file !== null && typeof (file as { path?: unknown }).path === "string",
    ),
    `${label} contains an invalid file manifest entry`,
  );
  return report as PackReport;
}

async function listFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const absolutePath = join(current, entry.name);
      if (entry.isDirectory()) await visit(absolutePath);
      else if (entry.isFile())
        files.push(relative(packageRoot, absolutePath).split(sep).join("/"));
    }
  };
  await visit(directory);
  return files;
}

async function requiredPackageFiles(): Promise<string[]> {
  const sourceFiles = (await listFiles(join(packageRoot, "src"))).filter(
    (file) => !file.startsWith(UI_SOURCE_PREFIX),
  );
  const builtUiFiles = await listFiles(join(packageRoot, "dist", "ui"));
  return [...new Set([...REQUIRED_PACKAGE_FILES, ...sourceFiles, ...builtUiFiles])].sort();
}

function validateManifest(report: PackReport, requiredFiles: readonly string[], label: string): void {
  const manifest = new Set(report.files.map((file) => file.path));
  const missing = requiredFiles.filter((file) => !manifest.has(file));
  invariant(missing.length === 0, `${label} is missing required files:\n${missing.join("\n")}`);
  const unexpected = [...manifest].filter((file) => !isAllowedPackageFile(file)).sort();
  invariant(
    unexpected.length === 0,
    `${label} contains files that are not part of the runtime package:\n${unexpected.join("\n")}`,
  );
}

async function expectImportFailure(specifier: string, consumerDirectory: string): Promise<void> {
  const result = await runCommand(
    [bunExecutable, "--eval", `await import(${JSON.stringify(specifier)})`],
    consumerDirectory,
  );
  invariant(result.exitCode !== 0, `Unsupported package import unexpectedly succeeded: ${specifier}`);
}

async function main(): Promise<void> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "serve-emu-package-smoke-"));
  try {
    const [dryRunDirectory, packDirectory, consumerDirectory] = ["dry-run", "packed", "consumer"].map(
      (name) => join(temporaryRoot, name),
    );
    await Promise.all(
      [dryRunDirectory, packDirectory, consumerDirectory].map((directory) =>
        mkdir(directory, { recursive: true }),
      ),
    );

    // The real pack runs `prepack` like `npm publish` does, so it also proves
    // that the scrcpy server is fetched and verified before packing.
    const requiredFiles = await requiredPackageFiles();
    const packReport = await pack([], packDirectory, "npm pack");
    validateManifest(packReport, requiredFiles, "packed tarball manifest");

    const dryRunReport = await pack(
      ["--dry-run", "--ignore-scripts"],
      dryRunDirectory,
      "npm pack --dry-run",
    );
    validateManifest(dryRunReport, requiredFiles, "npm pack --dry-run manifest");
    invariant(
      JSON.stringify(dryRunReport.files.map((file) => file.path).sort()) ===
        JSON.stringify(packReport.files.map((file) => file.path).sort()),
      "npm pack --dry-run and the real tarball reported different file manifests",
    );

    invariant(
      basename(packReport.filename) === packReport.filename,
      `npm returned an unsafe tarball filename: ${packReport.filename}`,
    );
    const tarballPath = join(packDirectory, packReport.filename);
    const tarball = await stat(tarballPath);
    invariant(tarball.isFile() && tarball.size > 0, `npm did not create a non-empty tarball: ${tarballPath}`);

    await writeFile(
      join(consumerDirectory, "package.json"),
      `${JSON.stringify({ name: "serve-emu-package-smoke-consumer", private: true, type: "module" }, null, 2)}\n`,
      "utf8",
    );
    await runSuccessfully(
      [bunExecutable, "install", "--ignore-scripts", "--no-progress", "--no-summary", tarballPath],
      consumerDirectory,
    );

    const installedRoot = join(consumerDirectory, "node_modules", "serve-emu");
    const installedServerDigest = createHash("sha256")
      .update(await readFile(join(installedRoot, VENDORED_SCRCPY_SERVER)))
      .digest("hex");
    invariant(
      installedServerDigest === SCRCPY_SERVER_SHA256,
      `Installed ${VENDORED_SCRCPY_SERVER} has SHA-256 ${installedServerDigest}, expected ${SCRCPY_SERVER_SHA256}`,
    );
    const reader = await readFile(join(installedRoot, "vendor/tree-reader.dex"));
    invariant(
      reader.subarray(0, 4).toString() === "dex\n" &&
        reader.equals(await readFile(join(packageRoot, "vendor/tree-reader.dex"))),
      "Installed tree reader must match the bundled Android DEX file",
    );
    // React is bundled into dist/ui; the CLI must not need it installed.
    invariant(
      !existsSync(join(consumerDirectory, "node_modules", "react")),
      "Installing serve-emu pulled in react, which only the UI build needs",
    );

    const installedManifest = JSON.parse(
      await readFile(join(installedRoot, "package.json"), "utf8"),
    ) as { exports?: unknown };
    invariant(
      typeof installedManifest.exports === "object" &&
        installedManifest.exports !== null &&
        !Array.isArray(installedManifest.exports) &&
        Object.keys(installedManifest.exports).length === 0,
      "Installed package does not contain the documented CLI-only export policy",
    );

    const cliResult = await runCommand([bunExecutable, "run", "serve-emu", "--help"], consumerDirectory, {
      ...process.env,
      SERVE_EMU_UPDATE_CHECK: "0",
    });
    invariant(
      cliResult.exitCode === 0 && cliResult.stdout.includes("Usage:") && cliResult.stdout.includes("serve-emu"),
      [
        "Installed serve-emu CLI did not print help successfully",
        cliResult.stdout.trim(),
        cliResult.stderr.trim(),
      ]
        .filter(Boolean)
        .join("\n"),
    );

    const runHelp = await runSuccessfully([bunExecutable, "run", "serve-emu", "run", "--help"], consumerDirectory);
    invariant(runHelp.includes("serve-emu run <flow.json>"), "The installed flow runner did not print help");

    await expectImportFailure("serve-emu", consumerDirectory);
    await expectImportFailure("serve-emu/src/adb.ts", consumerDirectory);
    console.log(`Package smoke test passed: ${packReport.filename} (${packReport.files.length} files)`);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

await main();
