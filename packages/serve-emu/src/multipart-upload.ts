import Busboy, { type BusboyFileStream } from "@fastify/busboy";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StreamWriter } from "./stream-writer.ts";
import {
  HttpBodyError,
  bodySignals,
  cancelUnlockedBody,
  checkContentLength,
  readBodyChunks,
} from "./request-body.ts";

const DEFAULT_HEADER_PAIRS = 32;
const DEFAULT_HEADER_BYTES = 16 * 1024;
const MAX_CONTENT_TYPE_BYTES = 1024;
const DEFAULT_STREAM_HIGH_WATER_MARK = 64 * 1024;
const PARSER_FEED_BYTES = 64 * 1024;
// Busboy must see the final boundary and optional CRLF in the same write. Its
// Dicer backend stops accepting callbacks after recognizing the closing `--`,
// so retain a small, fixed tail instead of risking a split immediately after
// the boundary. Multipart boundaries are limited to 70 characters by RFC 2046.
const PARSER_TRAILER_BYTES = 8 * 1024;

/**
 * Batch tiny chunks and retain the closing boundary. Busboy may keep slices
 * after a write, so give it the filled buffer and copy only the trailer.
 */
async function feedParser(
  parser: Busboy,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const writer = new StreamWriter(parser);
  parser.once("close", () => {
    if (!parser.writableFinished) writer.fail(signal.reason ?? parserFailure("parser closed"));
  });
  const capacity = PARSER_FEED_BYTES + PARSER_TRAILER_BYTES;
  let buffer = Buffer.allocUnsafe(capacity);
  let used = 0;

  const append = async (chunk: Uint8Array) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (used === capacity) {
        await writer.write(buffer.subarray(0, PARSER_FEED_BYTES), signal);
        const next = Buffer.allocUnsafe(capacity);
        buffer.copy(next, 0, PARSER_FEED_BYTES);
        buffer = next;
        used = PARSER_TRAILER_BYTES;
      }
      const size = Math.min(capacity - used, chunk.length - offset);
      buffer.set(size === chunk.length ? chunk : chunk.subarray(offset, offset + size), used);
      offset += size;
      used += size;
    }
  };

  await readBodyChunks(reader, maxBytes, () => signal.throwIfAborted(), append);
  signal.throwIfAborted();
  if (used) await writer.write(buffer.subarray(0, used), signal);
  parser.end();
}

export const MULTIPART_UPLOAD_ERROR_STATUS = {
  "invalid-multipart": 400,
  "unexpected-multipart-part": 400,
  "upload-write-failed": 500,
  "upload-cleanup-failed": 500,
} as const;

export type MultipartUploadErrorCode =
  keyof typeof MULTIPART_UPLOAD_ERROR_STATUS;

type MultipartUploadErrorOptions = {
  cause?: unknown;
};

export class MultipartUploadError extends Error {
  readonly code: MultipartUploadErrorCode;
  readonly status: (typeof MULTIPART_UPLOAD_ERROR_STATUS)[MultipartUploadErrorCode];

  constructor(
    code: MultipartUploadErrorCode,
    message: string,
    options: MultipartUploadErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "MultipartUploadError";
    this.code = code;
    this.status = MULTIPART_UPLOAD_ERROR_STATUS[code];
  }
}

export type StagedMultipartFile = {
  path: string;
  filename: string;
  mediaType: string;
  size: number;
  cleanup: () => Promise<void>;
};

export type StageMultipartUploadOptions = {
  fieldName: string;
  maxBodyBytes: number;
  maxFileBytes: number;
  signal?: AbortSignal;
  tempRoot?: string;
  maxHeaderPairs?: number;
  maxHeaderBytes?: number;
  highWaterMark?: number;
  fileHighWaterMark?: number;
  writerFactory?: (path: string) => Writable;
};

function assertNonNegativeSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

function assertPositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function aborted(signal: AbortSignal): HttpBodyError {
  return new HttpBodyError("request-aborted", "multipart upload aborted", {
    cause: signal.reason,
  });
}

function normalizeFailure(error: unknown): Error {
  if (error instanceof Error) return error;
  return new MultipartUploadError(
    "invalid-multipart",
    "multipart upload failed",
    { cause: error },
  );
}

function parserFailure(error: unknown): MultipartUploadError {
  return new MultipartUploadError(
    "invalid-multipart",
    "request body is not valid multipart/form-data",
    { cause: error },
  );
}

/**
 * Stream exactly one multipart file field into a uniquely-created temporary
 * directory. The caller owns the returned file until it calls `cleanup()`.
 */
export async function stageMultipartUpload(
  request: Request,
  options: StageMultipartUploadOptions,
): Promise<StagedMultipartFile> {
  if (!options.fieldName) throw new TypeError("fieldName must not be empty");
  assertNonNegativeSafeInteger(options.maxBodyBytes, "maxBodyBytes");
  assertNonNegativeSafeInteger(options.maxFileBytes, "maxFileBytes");
  const maxHeaderPairs = options.maxHeaderPairs ?? DEFAULT_HEADER_PAIRS;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_HEADER_BYTES;
  const highWaterMark =
    options.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
  const fileHighWaterMark =
    options.fileHighWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
  assertPositiveSafeInteger(maxHeaderPairs, "maxHeaderPairs");
  assertPositiveSafeInteger(maxHeaderBytes, "maxHeaderBytes");
  assertPositiveSafeInteger(highWaterMark, "highWaterMark");
  assertPositiveSafeInteger(fileHighWaterMark, "fileHighWaterMark");

  const signals = bodySignals(request, options.signal);
  try {
    const alreadyAborted = signals.find((signal) => signal.aborted);
    if (alreadyAborted) throw aborted(alreadyAborted);
    checkContentLength(request, options.maxBodyBytes);
  } catch (error) {
    await cancelUnlockedBody(request.body, error);
    throw error;
  }

  let directory: string | null = null;
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!directory) return Promise.resolve();
    cleanupPromise ??= rm(directory, { recursive: true, force: true });
    return cleanupPromise;
  };

  let parser: Busboy | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let activeFile: BusboyFileStream | null = null;
  let activeWriter: Writable | null = null;
  let ingestion: Promise<void> | null = null;
  let filePipeline: Promise<void> | null = null;
  let primaryFailure: Error | null = null;
  const processing = new AbortController();
  const parserDone = Promise.withResolvers<void>();
  const fileDone = Promise.withResolvers<void>();
  void parserDone.promise.catch(() => {});
  void fileDone.promise.catch(() => {});

  const recordFailure = (error: Error): Error => {
    primaryFailure ??= error;
    return primaryFailure;
  };
  const stop = (error: Error) => {
    const failure = recordFailure(error);
    parserDone.reject(failure);
    fileDone.reject(failure);
    if (!processing.signal.aborted) processing.abort(failure);
    // Before ingestion takes a reader (an abort during mkdtemp, or an early
    // validation failure) the body is still unlocked and must be cancelled
    // directly, or the client keeps sending into a request nobody reads.
    if (reader) void reader.cancel(failure).catch(() => {});
    else void cancelUnlockedBody(request.body, failure);
    activeFile?.destroy();
    activeWriter?.destroy();
    parser?.destroy();
  };

  const abortListeners = signals.map((signal) => {
    const onAbort = () => stop(aborted(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    return { signal, onAbort };
  });

  try {
    try {
      directory = await mkdtemp(
        join(options.tempRoot ?? tmpdir(), "serve-emu-upload-"),
      );
    } catch (cause) {
      throw new MultipartUploadError(
        "upload-write-failed",
        "failed to create multipart upload directory",
        { cause },
      );
    }
    const racedAbort = signals.find((signal) => signal.aborted);
    if (racedAbort) throw aborted(racedAbort);

    const contentType = request.headers.get("content-type");
    if (!contentType) {
      throw parserFailure("missing content-type header");
    }
    if (Buffer.byteLength(contentType, "utf8") > MAX_CONTENT_TYPE_BYTES) {
      throw parserFailure("content-type header is too large");
    }

    let stagedPath = join(directory, "upload");
    let filename: string | null = null;
    let mediaType: string | null = null;
    let size = 0;
    let fileSeen = false;
    let parserFinished = false;

    try {
      parser = new Busboy({
        headers: { "content-type": contentType },
        highWaterMark,
        fileHwm: fileHighWaterMark,
        preservePath: false,
        limits: {
          fieldNameSize: Buffer.byteLength(options.fieldName, "utf8"),
          fieldSize: 0,
          fields: 0,
          fileSize: options.maxFileBytes,
          files: 1,
          parts: 1,
          headerPairs: maxHeaderPairs,
          headerSize: maxHeaderBytes,
        },
      });
    } catch (error) {
      throw parserFailure(error);
    }

    parser.once("error", (error) => {
      const failure = recordFailure(parserFailure(error));
      parserDone.reject(failure);
    });
    parser.once("close", () => {
      if (!parserFinished) {
        parserDone.reject(
          primaryFailure ?? parserFailure("multipart parser closed early"),
        );
      }
    });
    const rejectFile = (error: Error) => fileDone.reject(recordFailure(error));
    const unexpectedPart = (message: string) =>
      rejectFile(new MultipartUploadError("unexpected-multipart-part", message));
    const missingFile = () => unexpectedPart(`multipart field ${options.fieldName} must be a file`);
    const oversizedFile = (limit: number) =>
      rejectFile(new HttpBodyError("payload-too-large", `multipart file exceeds ${options.maxFileBytes} bytes`, {
        limit: options.maxFileBytes,
        received: limit + 1,
      }));

    parser.once("finish", () => {
      parserFinished = true;
      if (!fileSeen) missingFile();
      parserDone.resolve();
    });
    parser.once("partsLimit", () => unexpectedPart("multipart upload must contain exactly one part"));
    parser.once("filesLimit", () => unexpectedPart("multipart upload must contain exactly one file"));
    parser.once("fieldsLimit", missingFile);
    parser.on("file", (fieldName, stream, uploadedFilename, _encoding, mimeType) => {
      if (fileSeen || fieldName !== options.fieldName) {
        stream.resume();
        return unexpectedPart(`unexpected multipart file field ${fieldName}`);
      }
      if (typeof uploadedFilename !== "string") {
        stream.resume();
        return unexpectedPart(`multipart field ${options.fieldName} must include a filename`);
      }

      fileSeen = true;
      filename = uploadedFilename;
      mediaType = mimeType;
      if (uploadedFilename.toLowerCase().endsWith(".apk")) {
        // Recent adb versions reject local install paths without an APK
        // suffix, even when the uploaded filename itself is valid.
        stagedPath = join(directory!, "upload.apk");
      }
      activeFile = stream;
      stream.once("limit", () => oversizedFile(options.maxFileBytes));

      try {
        activeWriter = options.writerFactory
          ? options.writerFactory(stagedPath)
          : createWriteStream(stagedPath, { flags: "wx", mode: 0o600 });
        filePipeline = pipeline(stream, activeWriter, {
          signal: processing.signal,
        }).then(
          () => {
            if (stream.truncated) return oversizedFile(stream.bytesRead);
            size = stream.bytesRead;
            activeFile = null;
            activeWriter = null;
            fileDone.resolve();
          },
          (cause) => rejectFile(primaryFailure ?? new MultipartUploadError(
            "upload-write-failed", "failed to write multipart upload", { cause },
          )),
        );
      } catch (cause) {
        stream.resume();
        rejectFile(new MultipartUploadError(
          "upload-write-failed", "failed to create multipart upload file", { cause },
        ));
      }
    });

    if (!request.body) {
      throw parserFailure("multipart request body is missing");
    }
    reader = request.body.getReader();
    ingestion = feedParser(parser, reader, options.maxBodyBytes, processing.signal);
    await Promise.all([ingestion, parserDone.promise, fileDone.promise]);
    if (processing.signal.aborted) throw processing.signal.reason;
    if (primaryFailure) throw primaryFailure;
    if (filename === null || mediaType === null) {
      throw parserFailure("multipart file metadata is missing");
    }
    reader.releaseLock();
    reader = null;
    return { path: stagedPath, filename, mediaType, size, cleanup };
  } catch (error) {
    const failure = recordFailure(normalizeFailure(error));
    stop(failure);
    await Promise.allSettled([ingestion, filePipeline]);
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new MultipartUploadError(
        "upload-cleanup-failed",
        "failed to clean up multipart upload",
        { cause: new AggregateError([failure, cleanupError]) },
      );
    }
    throw failure;
  } finally {
    for (const { signal, onAbort } of abortListeners) {
      signal.removeEventListener("abort", onAbort);
    }
    if (reader) {
      try {
        reader.releaseLock();
      } catch {}
    }
  }
}
