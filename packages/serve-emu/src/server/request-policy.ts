import { isIP } from "node:net";

/**
 * Reduces a Host header or a configured host name to a lowercase hostname
 * without port, IPv6 brackets, or trailing dot. Returns null for anything that
 * is not a bare `host[:port]` authority.
 */
export function normalizeHostname(value: string): string | null {
  const trimmed = value.trim();
  // `*` is rejected so a wildcard `--allowed-host` fails at startup instead
  // of silently matching nothing.
  if (!trimmed || /[\s/?#@\\*]/.test(trimmed)) return null;
  // `--host ::1` is a bare IPv6 address, which is not a valid URL authority.
  if (isIP(trimmed) === 6) return trimmed.toLowerCase();
  let hostname: string;
  try {
    hostname = new URL(`http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  return hostname || null;
}

/**
 * Host names a server without a token answers to. A hostile page can rebind
 * its own DNS name to 127.0.0.1 and then pass any same-origin check, so only
 * names that never go through DNS (IP literals and `localhost`) are accepted,
 * plus names the user configured explicitly.
 */
const MAX_HOST_CACHE_ENTRIES = 256;

export function createHostAllowlist(
  configured: Iterable<string | undefined>,
): (hostHeader: string | null) => boolean {
  const allowed = new Set<string>();
  for (const name of configured) {
    if (!name) continue;
    const hostname = normalizeHostname(name);
    if (hostname) allowed.add(hostname);
  }
  const cache = new Map<string, boolean>();
  return (hostHeader) => {
    // Browsers always send Host. A request without one is a raw HTTP client,
    // which cannot be a rebound page.
    if (hostHeader === null) return true;
    const cached = cache.get(hostHeader);
    if (cached !== undefined) return cached;
    const hostname = normalizeHostname(hostHeader);
    const verdict =
      hostname !== null &&
      (isIP(hostname) !== 0 ||
        hostname === "localhost" ||
        hostname.endsWith(".localhost") ||
        allowed.has(hostname));
    if (cache.size >= MAX_HOST_CACHE_ENTRIES) cache.clear();
    cache.set(hostHeader, verdict);
    return verdict;
  };
}

/**
 * Fetch Metadata resource isolation. Browsers label requests started by
 * another site `Sec-Fetch-Site: cross-site`; only navigations to the UI may
 * cross sites (opening it from a link, or an IDE browser that frames it).
 * Navigating a cross-site frame to `/api`, `/health`, or `/ws` is refused: the
 * framing page cannot read the result, but each load would still run device
 * work such as a screencap or a logcat child. Clients that send no Fetch
 * Metadata, such as the CLI and agents, are unaffected.
 */
export function fetchMetadataAllowed(req: Request, parsedUrl?: URL): boolean {
  if (req.headers.get("sec-fetch-site") !== "cross-site") return true;
  const dest = req.headers.get("sec-fetch-dest");
  const { pathname } = parsedUrl ?? new URL(req.url);
  return (
    !isServicePath(pathname) &&
    (req.method === "GET" || req.method === "HEAD") &&
    req.headers.get("sec-fetch-mode") === "navigate" &&
    dest !== "object" &&
    dest !== "embed"
  );
}

function isServicePath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/health" ||
    pathname === "/ws"
  );
}
