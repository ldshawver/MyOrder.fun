import cors from "cors";
import type { Request, RequestHandler } from "express";

const PRODUCTION_ORIGIN = "https://myorder.fun";
const STAGING_ORIGIN = "https://staging.myorder.fun";
const DEV_ORIGINS = [
  "https://dev.myorder.fun",
  "http://localhost:5173", "http://127.0.0.1:5173",
  "http://localhost:18081", "http://127.0.0.1:18081",
];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// Clerk owns OAuth code/state validation on this exact endpoint. Apple
// documents cross-site form_post authentication navigation; this is not
// permission to make a credentialed cross-origin API/fetch request.
const CLERK_OAUTH_CALLBACK = "/api/__clerk/v1/oauth_callback";
const APPLE_ID_ORIGIN = "https://appleid.apple.com";

export function browserOrigins(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  if (env.NODE_ENV === "production") return new Set([PRODUCTION_ORIGIN]);
  if (env.NODE_ENV === "staging") return new Set([STAGING_ORIGIN]);
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    const origins = new Set(DEV_ORIGINS);
    for (const raw of (env.MYORDER_BROWSER_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean)) {
      let url: URL;
      try { url = new URL(raw); } catch { throw new Error("Invalid development browser origin"); }
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (raw !== url.origin || !(url.protocol === "https:" || (local && url.protocol === "http:")) || url.username || url.password || url.hostname.includes("*") || url.hostname.endsWith(".")) throw new Error("Invalid development browser origin");
      origins.add(raw);
    }
    return origins;
  }
  // Unknown environments never implicitly trust a browser origin.
  return new Set();
}

function referrerOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.username || url.password || !["http:", "https:"].includes(url.protocol) ? null : url.origin;
  } catch { return null; }
}

function appleOAuthFormNavigation(req: Request, origin: string | undefined, referer: string | null): boolean {
  return req.method === "POST" && req.path === CLERK_OAUTH_CALLBACK
    && req.get("Sec-Fetch-Mode") === "navigate" && req.get("Sec-Fetch-Dest") === "document"
    && req.is("application/x-www-form-urlencoded") === "application/x-www-form-urlencoded"
    && (origin === APPLE_ID_ORIGIN || (origin === undefined && referer === APPLE_ID_ORIGIN));
}

/**
 * Browser provenance is checked before both Clerk proxy and app routes. CORS
 * alone only hides a response, not cookie-authenticated side effects.
 * Cookie-free non-browser requests still need existing endpoint auth/signature
 * checks. A Bearer header does not exempt a request that also carries cookies.
 */
export function browserOriginPolicy(origins: ReadonlySet<string> = browserOrigins()): RequestHandler {
  const allowedCors = cors({
    credentials: true,
    origin: (origin, callback) => callback(null, !!origin && origins.has(origin)),
  });
  return (req, res, next) => {
    const origin = req.get("Origin");
    const referer = referrerOrigin(req.get("Referer"));
    res.vary("Origin");
    const reject = () => {
      res.setHeader("Cache-Control", "no-store");
      res.status(403).json({ error: "BROWSER_ORIGIN_NOT_ALLOWED" });
    };
    // Top-level provider callback navigation receives no CORS permission,
    // even when its source is the documented Apple authentication origin.
    if (appleOAuthFormNavigation(req, origin, referer)) { next(); return; }
    if (origin !== undefined && !origins.has(origin)) { reject(); return; }
    if (!SAFE_METHODS.has(req.method) && origin === undefined) {
      const cookie = Boolean(req.get("Cookie"));
      const browser = Boolean(req.get("Sec-Fetch-Site") || req.get("Sec-Fetch-Mode") || req.get("Sec-Fetch-Dest"));
      // An explicit bearer without ambient cookies is not a CSRF credential.
      // The downstream auth still verifies the token; a browser cannot send
      // this header cross-origin without a permitted CORS preflight.
      const bearerOnly = !cookie && /^Bearer [^\s,]+$/i.test(req.get("Authorization") ?? "");
      if ((cookie || (browser && !bearerOnly)) && (!referer || !origins.has(referer))) { reject(); return; }
    }
    // No-Origin probes and server integrations receive no CORS headers.
    if (origin === undefined) { next(); return; }
    allowedCors(req, res, next);
  };
}

/** The application, not an upstream proxy, owns browser response permission. */
export function removeUpstreamCors(headers: Record<string, string | string[] | undefined>): void {
  for (const name of Object.keys(headers)) if (name.toLowerCase().startsWith("access-control-")) delete headers[name];
  const varyName = Object.keys(headers).find(name => name.toLowerCase() === "vary") ?? "vary";
  const existing = headers[varyName];
  const fields = (Array.isArray(existing) ? existing.join(",") : existing ?? "").split(",").map(value => value.trim()).filter(Boolean);
  if (!fields.some(value => value.toLowerCase() === "origin" || value === "*")) fields.push("Origin");
  headers[varyName] = fields.join(", ");
}
