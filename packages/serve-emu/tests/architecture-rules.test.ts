import { describe, expect, test } from "bun:test";
import { basename, dirname, join, relative, resolve } from "node:path";

// Repository rules that used to live only in AGENTS.md, checked against the
// source instead. Each failure message says what to do.

const ROOT = resolve(import.meta.dir, "..");
const CODE = /\.(ts|tsx|js|mjs|cjs)$/;

function files(pattern: string): string[] {
  return [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]
    .filter((file) => !file.includes("node_modules/"))
    .sort();
}

const sources = new Map(
  [...files("src/**/*.{ts,tsx}"), ...files("scripts/**/*.ts")].map((file) => [
    file,
    require("node:fs").readFileSync(join(ROOT, file), "utf8") as string,
  ]),
);

const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s[^"'`;]*?from\s*["']([^"']+)["']|(?:^|[\s;(=])import\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[\s;])import\s*["']([^"']+)["']/gm;

/** Every import or re-export specifier in `source`, comments included. */
function specifiers(source: string): string[] {
  return [...source.matchAll(IMPORT_RE)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}

/** Repo-relative path a relative specifier points at, or null for packages. */
function target(file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  return relative(ROOT, resolve(ROOT, dirname(file), specifier));
}

const isBrowserCode = (file: string) =>
  file.startsWith("src/ui/") || file.startsWith("src/shared/");

function violations(check: (file: string, source: string) => string[]): string[] {
  return [...sources].flatMap(([file, source]) => check(file, source));
}

describe("architecture rules", () => {
  test("TypeScript and JavaScript file names are kebab-case", () => {
    const bad = [...files("{src,scripts,tests}/**/*")]
      .filter((file) => CODE.test(file))
      .filter((file) => !/^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+)+$/.test(basename(file)));
    expect(bad, "rename these files to kebab-case").toEqual([]);
  });

  test("server code imports local modules with an explicit extension; browser code without", () => {
    const bad = violations((file, source) =>
      specifiers(source)
        .filter((spec) => spec.startsWith("."))
        .filter((spec) =>
          isBrowserCode(file)
            ? /\.tsx?$/.test(spec)
            : !/\.(ts|tsx|json|js|mjs|css|html)$/.test(spec),
        )
        .map((spec) => `${file}: ${spec}`),
    );
    expect(
      bad,
      "server and scripts import `./x.ts`; src/ui and src/shared (bundled by Vite) import `./x`",
    ).toEqual([]);
  });

  test("shared wire contracts stay runtime-neutral", () => {
    const bad = violations((file, source) =>
      !file.startsWith("src/shared/")
        ? []
        : specifiers(source)
            .filter((spec) => {
              const to = target(file, spec);
              return to === null ? /^(node:|bun)/.test(spec) : !to.startsWith("src/shared/");
            })
            .map((spec) => `${file}: ${spec}`),
    );
    expect(bad, "src/shared may import only src/shared; server and UI both bundle it").toEqual([]);
  });

  test("the UI talks to the server over HTTP and WebSocket, not through server modules", () => {
    const bad = violations((file, source) =>
      !file.startsWith("src/ui/")
        ? []
        : specifiers(source)
            .filter((spec) => {
              const to = target(file, spec);
              return to !== null && !to.startsWith("src/ui/") && !to.startsWith("src/shared/");
            })
            .map((spec) => `${file}: ${spec}`),
    );
    expect(
      bad,
      "call the REST/WebSocket API from src/ui; put shared types in src/shared",
    ).toEqual([]);
  });

  test("API routes reach the device only through deps.device", () => {
    const forbidden = ["src/adb.ts", "src/app-info.ts", "src/app-management.ts", "src/emulator.ts"];
    const bad = violations((file, source) =>
      !file.startsWith("src/api/routes/")
        ? []
        : specifiers(source)
            .filter((spec) => forbidden.includes(target(file, spec) ?? ""))
            .map((spec) => `${file}: ${spec}`),
    );
    expect(
      bad,
      "add the command to src/device-service.ts and call deps.device inside runForContext(context, (ctx, signal) => …, req.signal)",
    ).toEqual([]);
  });

  test("input goes through the scrcpy control socket, never `adb shell input`", () => {
    const shellInput =
      /["'`]input["'`]\s*,\s*["'`](tap|swipe|text|keyevent|roll|motionevent|draganddrop|press|mouse|touchscreen|keycombination|scroll)\b|\bshell\s+input\s/;
    const bad = violations((file, source) => (shellInput.test(source) ? [file] : []));
    expect(bad, "encode the event in src/input.ts and write it to the control socket").toEqual([]);
  });

  test("video decoding stays in the stream worker", () => {
    const bad = violations((file, source) =>
      /\bVideoDecoder\b/.test(source) && file !== "src/ui/lib/stream-worker.ts" ? [file] : [],
    );
    expect(bad, "keep WebCodecs decode in src/ui/lib/stream-worker.ts, off the main thread").toEqual(
      [],
    );
  });

  test("knip has no ignore lists", async () => {
    const config = await Bun.file(join(ROOT, "knip.jsonc")).text();
    expect(
      config.match(/"ignore(Files|Dependencies)?"\s*:/g) ?? [],
      "wire an unused module into the CLI, server, UI, or a worker, or delete it",
    ).toEqual([]);
  });
});
