import { join } from "node:path";

const UI_ASSET_PATH = /^\/assets\/.*\.(?:js|css)$/;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const REVALIDATE_CACHE_CONTROL = "no-cache";

type PrecompressedChoice = { encoding: "br" | "gzip"; ext: "br" | "gz" };

function preferredEncodings(header: string | null): PrecompressedChoice[] {
  if (!header) return [];
  let br: number | undefined;
  let gzip: number | undefined;
  let wildcard: number | undefined;
  let identity: number | undefined;
  for (const entry of header.toLowerCase().split(",")) {
    const [name, weight] = entry.split(";");
    const coding = name.trim();
    if (coding !== "br" && coding !== "gzip" && coding !== "*" && coding !== "identity") continue;
    const q = weight === undefined ? 1 :
      Number(/^\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(weight)?.[1] ?? 0);
    if (coding === "br") br = q;
    else if (coding === "gzip") gzip = q;
    else if (coding === "*") wildcard = q;
    else identity = q;
  }
  const identityQ = identity ?? 0;
  const brQ = br ?? wildcard ?? 0;
  const gzipQ = gzip ?? wildcard ?? 0;
  const choices: Array<PrecompressedChoice & { q: number }> = [];
  if (brQ > 0 && brQ >= identityQ) choices.push({ encoding: "br", ext: "br", q: brQ });
  if (gzipQ > 0 && gzipQ >= identityQ) choices.push({ encoding: "gzip", ext: "gz", q: gzipQ });
  // Prefer higher q-value; break ties in favor of brotli over gzip.
  if (choices.length === 2 && choices[1]!.q > choices[0]!.q) {
    return [choices[1]!, choices[0]!];
  }
  return choices;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch === etag || ifNoneMatch === "*") return true;
  for (const candidate of ifNoneMatch.split(",")) {
    const trimmed = candidate.trim();
    if (trimmed === etag || trimmed === `W/${etag}`) return true;
  }
  return false;
}

/** Serves a file from the bundled UI directory, or a plain 404. */
export async function serveStaticFile(
  root: string,
  pathname: string,
  acceptEncoding: string | null = null,
  ifNoneMatch: string | null = null,
): Promise<Response> {
  const reqPath = pathname === "/" ? "/index.html" : pathname;
  if (
    reqPath.includes("..") ||
    ((reqPath.endsWith(".gz") || reqPath.endsWith(".br")) &&
      UI_ASSET_PATH.test(reqPath.slice(0, -3)))
  ) {
    return new Response("not found", { status: 404 });
  }
  const file = Bun.file(join(root, reqPath));
  const isAsset = UI_ASSET_PATH.test(reqPath);
  const baseHeaders: Record<string, string> = isAsset
    ? { Vary: "Accept-Encoding", "Cache-Control": IMMUTABLE_CACHE_CONTROL }
    : { "Cache-Control": REVALIDATE_CACHE_CONTROL };
  if (isAsset) {
    for (const { encoding, ext } of preferredEncodings(acceptEncoding)) {
      const compressed = Bun.file(join(root, `${reqPath}.${ext}`));
      if (await compressed.exists()) {
        const etag = `"${compressed.size.toString(36)}-${compressed.lastModified.toString(36)}-${ext}"`;
        const headers = {
          ...baseHeaders,
          ETag: etag,
          "Content-Encoding": encoding,
          "Content-Type": file.type,
        };
        if (etagMatches(ifNoneMatch, etag)) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(compressed, { headers });
      }
    }
  }
  if (await file.exists()) {
    const etag = `"${file.size.toString(36)}-${file.lastModified.toString(36)}"`;
    const headers = { ...baseHeaders, ETag: etag };
    if (etagMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(file, { headers });
  }
  return new Response("not found", { status: 404 });
}
