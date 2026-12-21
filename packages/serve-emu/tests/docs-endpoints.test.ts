import { describe, expect, test } from "bun:test";
import { createApiRoutes } from "../src/api/routes/index.ts";

// The README documents every route, and its curl examples and those of the
// published agent skill name only registered routes.

const REPO = new URL("../../../", import.meta.url);
const registered = new Set([
  "GET /health",
  ...createApiRoutes().map((route) => `${route.method} ${route.path}`),
]);

/** `METHOD /path` for every curl example in the fenced shell blocks of `markdown`. */
function curlEndpoints(markdown: string): Set<string> {
  const blocks = [...markdown.matchAll(/^```(?:sh|bash|shell)\n([\s\S]*?)^```/gm)].map((m) => m[1]!);
  const commands = blocks.flatMap((block) => block.replace(/\\\n\s*/g, " ").split("\n"));
  const endpoints = new Set<string>();
  for (const command of commands.filter((line) => /^\s*curl\b/.test(line))) {
    const url = command.match(
      /(?:\$\{?BASE\}?|https?:\/\/(?:127\.0\.0\.1|localhost):3300)(?:\/d\/[^/"'\s]+)?(\/[^"'\s?]*)/,
    );
    if (!url) continue;
    const explicit = command.match(/(?:-X|--request)\s+([A-Z]+)/)?.[1];
    const method =
      explicit ??
      (/\s(-T|--upload-file)\s/.test(command)
        ? "PUT"
        : /\s(-d|-F|--data[a-z-]*|--form)\s/.test(command)
          ? "POST"
          : "GET");
    endpoints.add(`${method} ${url[1]}`);
  }
  return endpoints;
}

/** `METHOD /path` named in inline code, such as `GET /api/camera` or `POST /api/tap|swipe`. */
function inlineEndpoints(markdown: string): Set<string> {
  const endpoints = new Set<string>();
  for (const [, method, path] of markdown.matchAll(
    /`(GET|POST|PUT|PATCH|DELETE) (\/(?:api|health)[^`?\s]*)/g,
  )) {
    const slash = path!.lastIndexOf("/");
    for (const leaf of path!.slice(slash + 1).split("|")) {
      endpoints.add(`${method} ${path!.slice(0, slash + 1)}${leaf}`);
    }
  }
  return endpoints;
}

const sorted = (values: Iterable<string>) => [...values].sort();

describe("documented endpoints", () => {
  test("the root README documents every route, and its curl examples only routes", async () => {
    const readme = await Bun.file(new URL("README.md", REPO)).text();
    const examples = curlEndpoints(readme);
    const documented = new Set([...examples, ...inlineEndpoints(readme)]);
    expect(
      sorted([...registered].filter((endpoint) => !documented.has(endpoint))),
      "document these routes in the HTTP API section of the root README.md, then run `bun run docs:sync`",
    ).toEqual([]);
    expect(
      sorted([...examples].filter((endpoint) => !registered.has(endpoint))),
      "README.md documents endpoints that are not registered",
    ).toEqual([]);
  });

  test("the published serve-emu skill only shows registered routes", async () => {
    const documented = curlEndpoints(
      await Bun.file(new URL("skills/serve-emu/SKILL.md", REPO)).text(),
    );
    expect(documented.size).toBeGreaterThan(10);
    expect(
      sorted([...documented].filter((endpoint) => !registered.has(endpoint))),
      "skills/serve-emu/SKILL.md documents endpoints that are not registered",
    ).toEqual([]);
  });
});
