import { describe, expect, test } from "bun:test";
import packageJson from "../package.json" with { type: "json" };
import {
  SCRCPY_SERVER_SHA256,
  SCRCPY_VERSION,
} from "../scripts/fetch-scrcpy.ts";
import {
  GOLDEN_SCRCPY_VERSION,
  PROTOCOL_GOLDEN_HEX,
  SCRCPY_VERSION_DOC_MARKER,
} from "./fixtures/protocol-golden.ts";

const PROTOCOL_DOC = Bun.file(
  new URL("../docs/protocol.md", import.meta.url),
);
const INPUT_SOURCE = Bun.file(new URL("../src/input.ts", import.meta.url));

describe("canonical protocol documentation", () => {
  test("the implementation, fixture, and docs pin one version and its server digest", async () => {
    expect(SCRCPY_VERSION).toBe(GOLDEN_SCRCPY_VERSION);
    expect(await PROTOCOL_DOC.exists()).toBe(true);
    const docs = await PROTOCOL_DOC.text();
    expect(docs).toContain(SCRCPY_VERSION_DOC_MARKER);
    expect(docs).toMatch(
      new RegExp(`^scrcpy-server-v${SCRCPY_VERSION}\\s+${SCRCPY_SERVER_SHA256}$`, "m"),
    );
    expect(packageJson.files).toContain(`vendor/scrcpy-server-v${SCRCPY_VERSION}`);
  });

  test("every parser golden is copied exactly into the protocol document", async () => {
    const docs = await PROTOCOL_DOC.text();
    for (const [name, value] of Object.entries(PROTOCOL_GOLDEN_HEX)) {
      expect(
        docs,
        `${name} golden is missing or mislabeled in docs/protocol.md`,
      ).toMatch(new RegExp(`^${name}:\\s+${value}$`, "m"));
    }
  });

  test("every control message type src/input.ts writes has a row in the control packet table", async () => {
    const source = await INPUT_SOURCE.text();
    const types = [...source.matchAll(/^const TYPE_[A-Z_]+ = (\d+);$/gm)].map((m) => m[1]!);
    expect(types.length).toBeGreaterThan(0);
    const docs = await PROTOCOL_DOC.text();
    const table = docs.slice(docs.indexOf("## Control socket packets"), docs.indexOf("## Key frames"));
    for (const type of types) {
      expect(
        table,
        `control type ${type} is encoded in src/input.ts but missing from docs/protocol.md`,
      ).toMatch(new RegExp(`^\\| [^|]+ \\| \`${type}\` \\|`, "m"));
    }
  });
});
