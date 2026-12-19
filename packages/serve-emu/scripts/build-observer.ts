import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");

function latest(directory: string, version: RegExp, file: string) {
  const base = join(sdk, directory);
  const found = readdirSync(base)
    .filter((name) => version.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((name) => join(base, name, file))
    .find(existsSync);
  if (!found) throw new Error(`Cannot find ${file} under ${base}`);
  return found;
}

const platform = latest("platforms", /^android-\d+(\.\d+)?$/, "android.jar");
if (parseInt(basename(dirname(platform)).slice("android-".length), 10) < 34) {
  throw new Error("Install Android SDK platform 34 or later to build the observer.");
}
const d8 = latest("build-tools", /^\d+\.\d+\.\d+$/, process.platform === "win32" ? "d8.bat" : "d8");
const javac = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "javac") : "javac";
const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });
const work = mkdtempSync(join(dist, ".observer-"));
const output = join(work, "serve-emu-observer.jar");

function run(cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`${cmd[0]} failed with exit code ${result.exitCode}`);
}

try {
  run([javac, "--release", "8", "-classpath", platform, "-d", work, "native/agent/ServeEmuObserver.java"]);
  const classes = readdirSync(work).filter((name) => name.endsWith(".class")).map((name) => join(work, name));
  run([d8, "--lib", platform, "--min-api", "24", "--output", output, ...classes]);
  renameSync(output, join(dist, "serve-emu-observer.jar"));
} finally {
  rmSync(work, { recursive: true, force: true });
}
