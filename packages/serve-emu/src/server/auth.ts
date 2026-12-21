import { timingSafeEqual } from "node:crypto";
import {
  createHostAllowlist,
  fetchMetadataAllowed,
  normalizeHostname,
} from "./request-policy.ts";

const SESSION_COOKIE = "semu_session";
const MAX_ORIGIN_CACHE_ENTRIES = 128;
const JSON_CONTENT_HEADERS = { "Content-Type": "application/json; charset=utf-8" } as const;
const UNAUTHORIZED_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "WWW-Authenticate": "Bearer",
} as const;
const UNAUTHORIZED_BODY = JSON.stringify({
  ok: false,
  error: { code: "unauthorized", message: "unauthorized" },
});
const forbiddenBodies = new Map<string, string>();

/** Constant-time compare against a pre-encoded secret using a reusable scratch buffer. */
function safeEqualBuffer(
  presented: string,
  expected: Buffer,
  scratch: Buffer,
): boolean {
  if (Buffer.byteLength(presented, "utf8") !== expected.length) return false;
  scratch.write(presented, 0, expected.length, "utf8");
  return timingSafeEqual(scratch, expected);
}

function readCookie(header: string | null, target: string): string | null {
  if (!header) return null;
  let found: string | null = null;
  const len = header.length;
  let start = 0;
  while (start <= len) {
    let end = header.indexOf(";", start);
    if (end === -1) end = len;
    const eq = header.indexOf("=", start);
    if (eq !== -1 && eq < end) {
      let kStart = start;
      let kEnd = eq;
      while (kStart < kEnd && header.charCodeAt(kStart) <= 32) kStart++;
      while (kEnd > kStart && header.charCodeAt(kEnd - 1) <= 32) kEnd--;
      if (
        kEnd - kStart === target.length &&
        header.startsWith(target, kStart)
      ) {
        let vStart = eq + 1;
        let vEnd = end;
        while (vStart < vEnd && header.charCodeAt(vStart) <= 32) vStart++;
        while (vEnd > vStart && header.charCodeAt(vEnd - 1) <= 32) vEnd--;
        found = header.slice(vStart, vEnd);
      }
    }
    start = end + 1;
  }
  return found;
}

function presentedToken(req: Request, url: URL): string | null {
  const authorization = req.headers.get("authorization");
  if (authorization && authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length).trim();
  }
  const cookie = readCookie(req.headers.get("cookie"), SESSION_COOKIE);
  if (cookie) return cookie;
  return url.searchParams.get("token");
}

const originHostCache = new Map<string, string | null>();

/**
 * Same-origin guard for state-changing requests and the WebSocket upgrade.
 * A missing Origin means a non-browser client (CLI/agent), which is gated by
 * the token check instead. A present Origin must match the request Host.
 */
function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let originHost = originHostCache.get(origin);
  if (originHost === undefined) {
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (originHostCache.size < MAX_ORIGIN_CACHE_ENTRIES) {
      originHostCache.set(origin, originHost);
    }
  }
  return originHost !== null && originHost === req.headers.get("host");
}

function forbiddenResponse(message: string): Response {
  let body = forbiddenBodies.get(message);
  if (body === undefined) {
    body = JSON.stringify({ ok: false, error: { code: "forbidden", message } });
    forbiddenBodies.set(message, body);
  }
  return new Response(body, { status: 403, headers: JSON_CONTENT_HEADERS });
}

/**
 * The access-control gate every request passes before routing. Returns the
 * response that ends the request (a 403, a 401, or the token-cookie bootstrap
 * redirect), or null when the request may go on to the API, `/health`, `/ws`,
 * or the UI. Throws at startup on an invalid allowed host name.
 */
export function createRequestGate(options: {
  /** Shared secret; empty or undefined disables auth. */
  token: string | undefined;
  /** The bind address, always served while auth is disabled. */
  host: string;
  allowedHosts: readonly string[] | undefined;
}): (req: Request, url: URL) => Response | null {
  const authToken =
    options.token && options.token.length > 0 ? options.token : null;
  const authTokenBuf = authToken ? Buffer.from(authToken, "utf8") : null;
  const compareScratch = authTokenBuf
    ? Buffer.allocUnsafe(authTokenBuf.length)
    : null;
  for (const name of options.allowedHosts ?? []) {
    if (!normalizeHostname(name)) {
      throw new Error(`invalid allowed host ${JSON.stringify(name)}`);
    }
  }
  const hostAllowed = createHostAllowlist([
    options.host,
    ...(options.allowedHosts ?? []),
  ]);
  let warnedForbiddenHost = false;

  const tokenValid = (req: Request, url: URL): boolean => {
    if (!authTokenBuf || !compareScratch) return true;
    const presented = presentedToken(req, url);
    return (
      presented !== null &&
      safeEqualBuffer(presented, authTokenBuf, compareScratch)
    );
  };

  return (req, url) => {
    // DNS-rebinding guard: without a token, a page whose own host name was
    // rebound to this address would pass the same-origin check below, so
    // only host names that cannot be rebound are served. With a token, the
    // secret and the host-scoped cookie already keep such pages out.
    if (!authToken) {
      const hostHeader = req.headers.get("host");
      if (!hostAllowed(hostHeader)) {
        if (!warnedForbiddenHost) {
          warnedForbiddenHost = true;
          console.warn(
            `Rejected a request for host ${JSON.stringify(hostHeader?.slice(0, 100))}. ` +
              "Without --token only IP addresses, localhost, and --allowed-host names are served.",
          );
        }
        return forbiddenResponse("forbidden host");
      }
    }
    if (!fetchMetadataAllowed(req, url)) {
      return forbiddenResponse("forbidden cross-site request");
    }

    // Bootstrap: exchange a valid one-time URL token for an HttpOnly cookie,
    // then redirect to a clean URL so the secret never lingers in the address
    // bar, browser history, or referer logs. Same-origin fetch/EventSource/WS
    // calls carry the cookie automatically afterward. Scoped to browser
    // navigations (Accept: text/html) so agents hitting `/api?token=` still
    // get their JSON response instead of a redirect.
    if (
      authToken &&
      authTokenBuf &&
      compareScratch &&
      req.method === "GET" &&
      url.search.includes("token=") &&
      (req.headers.get("accept") ?? "").includes("text/html")
    ) {
      const queryToken = url.searchParams.get("token");
      if (queryToken && safeEqualBuffer(queryToken, authTokenBuf, compareScratch)) {
        const clean = new URL(url);
        clean.searchParams.delete("token");
        // Browsers can interpret two leading slashes or backslashes as a new host.
        const pathname = clean.pathname.replace(/^[\/\\]+/, "/");
        return new Response(null, {
          status: 303,
          headers: {
            Location: `${pathname}${clean.search}`,
            "Set-Cookie": `${SESSION_COOKIE}=${authToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
          },
        });
      }
    }

    if (!tokenValid(req, url)) {
      return new Response(UNAUTHORIZED_BODY, {
        status: 401,
        headers: UNAUTHORIZED_HEADERS,
      });
    }

    // CSRF / cross-origin guard: reject upgrades and state-changing requests
    // whose Origin does not match the host. Applied even without auth so the
    // control channel is never open to arbitrary cross-origin pages.
    const pathname = url.pathname;
    if (
      pathname === "/ws" ||
      (pathname.startsWith("/d/") && pathname.endsWith("/ws")) ||
      (req.method !== "GET" && req.method !== "HEAD")
    ) {
      if (!originAllowed(req)) return forbiddenResponse("forbidden origin");
    }
    return null;
  };
}
