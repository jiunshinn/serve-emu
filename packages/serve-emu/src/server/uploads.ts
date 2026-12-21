import { MAX_CAMERA_IMAGE_BYTES } from "../camera-images.ts";
import { numericOptions } from "../numeric-options.ts";
import type { importMediaFile, installApk } from "../app-management.ts";
import type { DeviceSessionManager } from "../device-session-context.ts";
import {
  MultipartUploadError,
  type stageMultipartUpload,
} from "../multipart-upload.ts";
import { MAX_ROUTE_BODY_BYTES } from "../shared/route-limits.ts";
import {
  DEFAULT_MAX_ACTIVE_UPLOADS,
  DEFAULT_MAX_QUEUED_UPLOADS,
  DEFAULT_UPLOAD_QUEUE_TIMEOUT_MS,
  MAX_UPLOAD_QUEUE_TIMEOUT_MS,
  UploadManagerError,
  type UploadManager,
} from "../upload-manager.ts";
import type { DeviceContext } from "./types.ts";

export const DEFAULT_MAX_APK_UPLOAD_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_MEDIA_UPLOAD_BYTES = 1024 * 1024 * 1024;
export { DEFAULT_MAX_ACTIVE_UPLOADS, DEFAULT_MAX_QUEUED_UPLOADS, DEFAULT_UPLOAD_QUEUE_TIMEOUT_MS };
const MULTIPART_BODY_OVERHEAD_BYTES = 1024 * 1024;

const UPLOAD_DEFAULTS = {
  maxApkUploadBytes: DEFAULT_MAX_APK_UPLOAD_BYTES,
  maxMediaUploadBytes: DEFAULT_MAX_MEDIA_UPLOAD_BYTES,
  maxActiveUploads: DEFAULT_MAX_ACTIVE_UPLOADS,
  maxQueuedUploads: DEFAULT_MAX_QUEUED_UPLOADS,
  uploadQueueTimeoutMs: DEFAULT_UPLOAD_QUEUE_TIMEOUT_MS,
};

/** Validate upload limits before computing the server's request body limit. */
export function resolveUploadLimits(opts: Partial<typeof UPLOAD_DEFAULTS>) {
  const limits = numericOptions(UPLOAD_DEFAULTS, opts, (value, name) => {
    const allowZero = name === "maxQueuedUploads" || name === "uploadQueueTimeoutMs";
    if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
      throw new Error(`${name} must be ${allowZero ? "a non-negative" : "a positive"} safe integer`);
    }
  });
  if (limits.uploadQueueTimeoutMs > MAX_UPLOAD_QUEUE_TIMEOUT_MS) {
    throw new Error(
      `uploadQueueTimeoutMs must be at most ${MAX_UPLOAD_QUEUE_TIMEOUT_MS}`,
    );
  }
  const maxUploadFileBytes = Math.max(limits.maxApkUploadBytes, limits.maxMediaUploadBytes);
  if (
    maxUploadFileBytes >
    Number.MAX_SAFE_INTEGER - MULTIPART_BODY_OVERHEAD_BYTES * 2
  ) {
    throw new Error("upload byte limit is too large");
  }
  const maxRequestBodySize = Math.max(
    maxUploadFileBytes + MULTIPART_BODY_OVERHEAD_BYTES * 2,
    MAX_ROUTE_BODY_BYTES,
    MAX_CAMERA_IMAGE_BYTES,
  );
  return { ...limits, maxRequestBodySize };
}

/** Multipart uploads staged to disk and then applied to a session's device. */
export type UploadEndpoints = {
  /** Stages the `apk` field and installs it; resolves with the install result. */
  install(context: DeviceContext, req: Request): Promise<unknown>;
  /** Stages the `file` field and imports it into the device's media. */
  importFile(context: DeviceContext, req: Request): Promise<unknown>;
};

export function createUploadEndpoints(deps: {
  uploads: UploadManager;
  sessions: DeviceSessionManager<DeviceContext>;
  maxApkUploadBytes: number;
  maxMediaUploadBytes: number;
  stageUpload: typeof stageMultipartUpload;
  installApk: typeof installApk;
  importMediaFile: typeof importMediaFile;
}): UploadEndpoints {
  const { uploads, sessions, stageUpload, installApk, importMediaFile } = deps;
  const endpoint = (
    fieldName: "apk" | "file",
    action: typeof installApk | typeof importMediaFile,
  ) => async (context: DeviceContext, req: Request) => {
    const maxFileBytes = fieldName === "apk" ? deps.maxApkUploadBytes : deps.maxMediaUploadBytes;
    const { serial, generation } = context;
    return uploads.run(
      { context: { serial, generation }, requestSignal: req.signal, sessionSignal: context.signal },
      async ({ context: acceptedContext, signal }) => {
        const staged = await stageUpload(req, {
          fieldName,
          maxFileBytes,
          maxBodyBytes: maxFileBytes + MULTIPART_BODY_OVERHEAD_BYTES,
          signal,
        });
        try {
          sessions.assertCurrent(context);
          if (
            acceptedContext.serial !== context.serial ||
            acceptedContext.generation !== context.generation
          ) {
            throw new UploadManagerError(
              "device-session-changed",
              "device session changed during upload",
              acceptedContext,
            );
          }
          return await action(context.serial, staged, { signal });
        } finally {
          try {
            await staged.cleanup();
          } catch (error) {
            throw new MultipartUploadError(
              "upload-cleanup-failed",
              "failed to clean up multipart upload",
              { cause: error },
            );
          }
        }
      },
    );
  };

  return {
    install: endpoint("apk", installApk),
    importFile: endpoint("file", importMediaFile),
  };
}
