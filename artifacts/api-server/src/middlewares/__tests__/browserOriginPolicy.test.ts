import express from "express";
import supertest from "supertest";
import { describe, expect, it } from "vitest";
import { browserOriginPolicy, browserOrigins, removeUpstreamCors } from "../browserOriginPolicy";

const trusted = "https://myorder.fun";
const untrusted = "https://untrusted-example.invalid";
const production = () => browserOrigins({ NODE_ENV: "production" });
const noCors = (headers: Record<string, unknown>) => {
  expect(headers["access-control-allow-origin"]).toBeUndefined();
  expect(headers["access-control-allow-credentials"]).toBeUndefined();
  expect(headers["access-control-allow-methods"]).toBeUndefined();
  expect(headers["access-control-allow-headers"]).toBeUndefined();
};
function app(origins = production()) {
  const server = express();
  let changes = 0;
  let proxyCalls = 0;
  server.use(browserOriginPolicy(origins));
  server.all("/api/__clerk/v1/oauth_callback", (_req, res) => { proxyCalls++; res.redirect(302, "/sign-in"); });
  server.post("/api/__clerk/v1/client/sessions/:id/touch", (_req, res) => { proxyCalls++; res.json({ touched: true }); });
  server.get("/api/health", (_req, res) => res.json({ status: "ok" }));
  server.get("/api/private", (req, res) => req.get("Cookie") ? res.json({ syntheticPrivate: true }) : res.status(401).end());
  server.post("/api/private", (req, res) => {
    if (!req.get("Cookie") && req.get("Authorization") !== "Bearer synthetic-token") { res.status(401).end(); return; }
    changes++; res.json({ changed: true });
  });
  return { client: supertest(server), get changes() { return changes; }, get proxyCalls() { return proxyCalls; } };
}

describe("strict, environment-isolated browser origins", () => {
  it("isolates production, staging, exact development origins and unknown environments", () => {
    expect([...production()]).toEqual([trusted]);
    expect([...browserOrigins({ NODE_ENV: "production", MYORDER_BROWSER_ORIGINS: untrusted })]).toEqual([trusted]);
    expect([...browserOrigins({ NODE_ENV: "staging", MYORDER_BROWSER_ORIGINS: trusted })]).toEqual(["https://staging.myorder.fun"]);
    expect(browserOrigins({ NODE_ENV: "development", MYORDER_BROWSER_ORIGINS: "https://preview.example.test" }).has("https://preview.example.test")).toBe(true);
    expect(browserOrigins({ NODE_ENV: "development" }).has("http://127.0.0.1:18081")).toBe(true);
    expect([...browserOrigins({})]).toEqual([]);
    for (const bad of ["*", "null", "https://*.example.test", "https://example.test/path", "https://user@example.test", "http://example.test", "https://example.test/"]) {
      expect(() => browserOrigins({ NODE_ENV: "development", MYORDER_BROWSER_ORIGINS: bad })).toThrow("Invalid development browser origin");
    }
  });

  it.each([untrusted, "null", "https://myorder.fun.evil.invalid", "https://evil.invalid/myorder.fun", "http://myorder.fun", "https://myorder.fun:443", "https://myorder.fun/", "https://www.myorder.fun", "https://staging.myorder.fun", "https://dev.myorder.fun", "http://localhost:5173", "https://myorder.fun, https://evil.invalid"])("denies foreign origin %s before private response, writes or preflight", async origin => {
    const fixture = app();
    const read = await fixture.client.get("/api/private").set("Origin", origin).set("Cookie", "__session=synthetic");
    const write = await fixture.client.post("/api/private").set("Origin", origin).set("Cookie", "__session=synthetic").set("Authorization", "Bearer synthetic-token").send({});
    const preflight = await fixture.client.options("/api/private").set("Origin", origin).set("Access-Control-Request-Method", "POST").set("Access-Control-Request-Headers", "content-type,authorization");
    for (const response of [read, write, preflight]) {
      expect(response.status).toBe(403); expect(response.body).toEqual({ error: "BROWSER_ORIGIN_NOT_ALLOWED" });
      expect(response.headers.vary).toContain("Origin"); noCors(response.headers);
    }
    expect(fixture.changes).toBe(0);
  });

  it("allows only the exact staging browser origin in the staging process", async () => {
    const fixture = app(browserOrigins({ NODE_ENV: "staging" }));
    const allowed = await fixture.client.post("/api/private").set("Origin", "https://staging.myorder.fun").set("Cookie", "__session=synthetic").send({});
    expect(allowed.status).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://staging.myorder.fun");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    const foreign = await fixture.client.post("/api/private").set("Origin", trusted).set("Cookie", "__session=synthetic").send({});
    expect(foreign.status).toBe(403); noCors(foreign.headers);
    expect(fixture.changes).toBe(1);
  });

  it("trusted credentialed read, mutation and preflight are allowed; health without Origin stays public", async () => {
    const fixture = app();
    for (const response of [
      await fixture.client.get("/api/private").set("Origin", trusted).set("Cookie", "__session=synthetic"),
      await fixture.client.post("/api/private").set("Origin", trusted).set("Cookie", "__session=synthetic").send({}),
      await fixture.client.options("/api/private").set("Origin", trusted).set("Access-Control-Request-Method", "POST").set("Access-Control-Request-Headers", "content-type,authorization"),
    ]) {
      expect([200,204]).toContain(response.status); expect(response.headers["access-control-allow-origin"]).toBe(trusted);
      expect(response.headers["access-control-allow-credentials"]).toBe("true"); expect(response.headers.vary).toContain("Origin");
    }
    const health = await fixture.client.get("/api/health");
    expect(health.body).toEqual({ status: "ok" }); noCors(health.headers);
    expect(fixture.changes).toBe(1);
  });

  it.each([undefined, "https://evil.invalid/path", "https://myorder.fun.evil.invalid/", "https://myorder.fun@evil.invalid/", "not-a-url"])("rejects unverifiable cookie mutation without Origin (%s), even with bearer or forwarded host", async referer => {
    const fixture = app();
    const request = fixture.client.post("/api/private").set("Cookie", "__session=synthetic").set("Authorization", "Bearer synthetic-token").set("Host", "myorder.fun").set("X-Forwarded-Host", "myorder.fun").set("X-Forwarded-Proto", "https");
    if (referer) request.set("Referer", referer);
    const response = await request.send({});
    expect(response.status).toBe(403); noCors(response.headers); expect(fixture.changes).toBe(0);
  });

  it("allows exact trusted Referer fallback and cookie-free nonbrowser bearer but not unauthenticated writes", async () => {
    const fixture = app();
    const fallback = await fixture.client.post("/api/private").set("Cookie", "__session=synthetic").set("Referer", trusted + "/catalog").send({});
    expect(fallback.status).toBe(200); noCors(fallback.headers);
    const bearer = await fixture.client.post("/api/private").set("Authorization", "Bearer synthetic-token").send({});
    expect(bearer.status).toBe(200); noCors(bearer.headers);
    expect((await fixture.client.post("/api/private").set("Authorization", "Bearer synthetic-token").set("Sec-Fetch-Site", "same-origin").send({})).status).toBe(200);
    expect((await fixture.client.post("/api/private").set("Sec-Fetch-Site", "cross-site").send({})).status).toBe(403);
    expect((await fixture.client.post("/api/private").send({})).status).toBe(401);
    expect(fixture.changes).toBe(3);
  });

  it("preserves same-origin Clerk touch and GET login navigation while restricting exact Apple form callback", async () => {
    const fixture = app();
    expect((await fixture.client.post("/api/__clerk/v1/client/sessions/synthetic/touch").set("Origin", trusted).set("Cookie", "__session=synthetic").send({})).status).toBe(200);
    const foreignTouch = await fixture.client.post("/api/__clerk/v1/client/sessions/synthetic/touch").set("Origin", untrusted).set("Cookie", "__session=synthetic").send({});
    expect(foreignTouch.status).toBe(403); noCors(foreignTouch.headers);
    const oauthGet = await fixture.client.get("/api/__clerk/v1/oauth_callback?code=synthetic&state=synthetic").set("Sec-Fetch-Site", "cross-site").set("Cookie", "__session=synthetic");
    expect(oauthGet.status).toBe(302); noCors(oauthGet.headers);
    const callback = (path: string, origin: string, mode = "navigate") => fixture.client.post(path).set("Origin", origin).set("Cookie", "__session=synthetic").set("Sec-Fetch-Mode", mode).set("Sec-Fetch-Dest", "document").type("form").send({ code: "synthetic", state: "synthetic" });
    const apple = await callback("/api/__clerk/v1/oauth_callback", "https://appleid.apple.com");
    expect(apple.status).toBe(302); noCors(apple.headers);
    for (const response of [
      await callback("/api/__clerk/v1/oauth_callback", untrusted),
      await callback("/api/__clerk/v1/oauth_callback", "null"),
      await callback("/api/__clerk/v1/oauth_callback", "https://appleid.apple.com", "cors"),
      await callback("/api/__clerk/v1/oauth_callback/anything", "https://appleid.apple.com"),
      await callback("/api/__clerk/v1/oauth_callback/", "https://appleid.apple.com"),
      await callback("/api/__clerk/v1/client/sessions/synthetic/touch", "https://appleid.apple.com"),
    ]) { expect(response.status).toBe(403); noCors(response.headers); }
    expect(fixture.proxyCalls).toBe(3);
  });

  it("strips upstream proxy CORS headers case-insensitively and preserves Origin variance", () => {
    const headers = { "Access-Control-Allow-Origin": untrusted, "access-control-allow-credentials": "true", "access-control-expose-headers": "Authorization", vary: "Accept-Encoding", "set-cookie": ["synthetic"] };
    removeUpstreamCors(headers);
    expect(headers).toEqual({ vary: "Accept-Encoding, Origin", "set-cookie": ["synthetic"] });
  });
});
