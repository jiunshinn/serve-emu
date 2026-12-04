const HTTP_BODY_ERROR_STATUS = {
  "payload-too-large": 413,
  "too-many-body-chunks": 413,
  "invalid-content-length": 400,
  "request-aborted": 499,
  "body-read-failed": 400,
  "invalid-json": 400,
} as const;

export const MAX_REQUEST_BODY_CHUNKS = 262_144;
export const REQUEST_BODY_YIELD_INTERVAL = 256;

export type HttpBodyErrorCode = keyof typeof HTTP_BODY_ERROR_STATUS;
export type HttpBodyErrorStatus =
  (typeof HTTP_BODY_ERROR_STATUS)[HttpBodyErrorCode];

type HttpBodyErrorOptions = {
  cause?: unknown;
  limit?: number;
  received?: number;
};

export class HttpBodyError extends Error {
  readonly code: HttpBodyErrorCode;
  readonly status: HttpBodyErrorStatus;
  readonly limit?: number;
  readonly received?: number;

  constructor(
    code: HttpBodyErrorCode,
    message: string,
    options: HttpBodyErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "HttpBodyError";
    this.code = code;
    this.status = HTTP_BODY_ERROR_STATUS[code];
    this.limit = options.limit;
    this.received = options.received;
  }
}

function assertMaxBytes(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
}

export function abortedError(
  signal: AbortSignal,
  message = "request body read aborted",
): HttpBodyError {
  return new HttpBodyError("request-aborted", message, {
    cause: signal.reason,
  });
}

export function bodyTooLargeError(
  maxBytes: number,
  received?: number,
  message = `request body exceeds ${maxBytes} bytes`,
): HttpBodyError {
  return new HttpBodyError("payload-too-large", message, {
    limit: maxBytes,
    received,
  });
}

export function tooManyBodyChunksError(received: number): HttpBodyError {
  return new HttpBodyError(
    "too-many-body-chunks",
    `request body exceeds ${MAX_REQUEST_BODY_CHUNKS} chunks`,
    { limit: MAX_REQUEST_BODY_CHUNKS, received },
  );
}

export function yieldToMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export function parseContentLength(
  request: Request,
  maxBytes: number,
): number | null {
  const header = request.headers.get("content-length");
  if (header === null) return null;

  const value = header.trim();
  if (!/^\d+$/.test(value)) {
    throw new HttpBodyError(
      "invalid-content-length",
      "content-length must be a non-negative integer",
    );
  }

  const declared = value.length <= 15 ? Number(value) : BigInt(value);
  if (declared > maxBytes) {
    throw bodyTooLargeError(
      maxBytes,
      declared <= Number.MAX_SAFE_INTEGER ? Number(declared) : undefined,
    );
  }
  return Number(declared);
}

export async function cancelUnlockedBody(
  body: ReadableStream<Uint8Array> | null,
  reason: unknown,
): Promise<void> {
  if (!body || body.locked) return;
  try {
    await body.cancel(reason);
  } catch {}
}

/**
 * Materialize a small request body while enforcing the bytes actually read.
 * Content-Length is only an early rejection optimization; streamed bytes are
 * always counted, so a missing or understated header cannot bypass the limit.
 */
export async function readBodyLimited(
  request: Request,
  maxBytes: number,
  externalSignal?: AbortSignal,
): Promise<Uint8Array> {
  assertMaxBytes(maxBytes);

  try {
    parseContentLength(request, maxBytes);
  } catch (error) {
    await cancelUnlockedBody(request.body, error);
    throw error;
  }

  // AbortSignal.any deduplicates identical signals and forwards the first
  // abort reason, so one listener covers both the request and the caller.
  const aborts = [request.signal, externalSignal].filter(
    (signal, index, all): signal is AbortSignal =>
      signal !== undefined && all.indexOf(signal) === index,
  );
  const abortSignal =
    aborts.length > 1 ? AbortSignal.any(aborts) : aborts[0];
  if (abortSignal?.aborted) {
    const error = abortedError(abortSignal);
    await cancelUnlockedBody(request.body, error);
    throw error;
  }
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  let abortFailure: HttpBodyError | null = null;
  let cancelPromise: Promise<void> | null = null;
  const cancel = (reason: unknown): Promise<void> =>
    (cancelPromise ??= reader.cancel(reason).then(
      () => {},
      () => {},
    ));
  const onAbort = abortSignal
    ? () => {
        abortFailure ??= abortedError(abortSignal);
        void cancel(abortFailure);
      }
    : null;
  if (abortSignal && onAbort) {
    abortSignal.addEventListener("abort", onAbort, { once: true });
    if (abortSignal.aborted) onAbort();
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  let chunksRead = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (abortFailure) throw abortFailure;
      if (next.done) break;

      chunksRead += 1;
      if (chunksRead > MAX_REQUEST_BODY_CHUNKS) {
        const error = tooManyBodyChunksError(chunksRead);
        await cancel(error);
        throw error;
      }

      const chunk = next.value;
      received += chunk.byteLength;
      if (received > maxBytes) {
        const error = bodyTooLargeError(maxBytes, received);
        await cancel(error);
        throw error;
      }
      chunks.push(chunk);

      if (chunksRead % REQUEST_BODY_YIELD_INTERVAL === 0) {
        await yieldToMacrotask();
        if (abortFailure) throw abortFailure;
      }
    }

    if (abortFailure) throw abortFailure;
    if (chunks.length === 0) return new Uint8Array();
    if (chunks.length === 1) return chunks[0]!;
    const body = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } catch (cause) {
    const error =
      cause instanceof HttpBodyError
        ? cause
        : abortFailure ??
          new HttpBodyError(
            "body-read-failed",
            "failed to read request body",
            { cause },
          );
    await cancel(error);
    throw error;
  } finally {
    if (abortSignal && onAbort) {
      abortSignal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
  }
}

export async function readJsonLimited(
  request: Request,
  maxBytes: number,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const body = await readBodyLimited(request, maxBytes, externalSignal);
  try {
    const text = UTF8_FATAL_DECODER.decode(body);
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new HttpBodyError("invalid-json", "request body is not valid JSON", {
      cause,
    });
  }
}
