import type { LocalUploadFile } from "../../src/app-management.ts";
import type { ExecOpts, ExecResult, execText } from "../../src/exec.ts";

export type ExecCall = {
  cmd: string;
  args: string[];
  opts: ExecOpts | undefined;
};

import { execResultOf as result } from "./exec-fake.ts";

export { result };

export function upload(
  overrides: Partial<LocalUploadFile> = {},
): LocalUploadFile {
  return {
    path: "/private/tmp/serve-emu-upload/upload",
    filename: "sample.apk",
    mediaType: "application/octet-stream",
    size: 128,
    ...overrides,
  };
}

export function recordingExec(
  calls: ExecCall[],
  response: ExecResult<string> = result(),
): typeof execText {
  return async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    return response;
  };
}
