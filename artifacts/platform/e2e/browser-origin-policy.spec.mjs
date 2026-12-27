import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { browserOriginPolicy } from "../../api-server/src/middlewares/browserOriginPolicy.ts";

const requireApi = createRequire(new URL("../../api-server/package.json", import.meta.url));
const express = requireApi("express");
const listen = app => new Promise(resolve => {
  const server = app.listen(0, "127.0.0.1", () => resolve(server));
});
const origin = server => `http://127.0.0.1:${server.address().port}`;
const close = server => new Promise(resolve => server.close(resolve));

test("real Chromium denies credentialed foreign-origin read, simple mutation and preflight", async ({ page }) => {
  const api = express();
  const foreign = express();
  const origins = new Set();
  let changes = 0;
  const seen = [];
  // Test-only evidence that SameSite cookies really reached the boundary.
  api.use((req, _res, next) => { if (req.path === "/private") seen.push({ method: req.method, origin: req.get("Origin"), cookie: !!req.get("Cookie") }); next(); });
  // Construct the production middleware behavior with an isolated loopback
  // origin rather than contacting any real domain or account.
  api.use(browserOriginPolicy(origins));
  api.get("/", (_req, res) => res.setHeader("Set-Cookie", "__session=synthetic; SameSite=Lax; Path=/").type("html").send("<title>Trusted fixture</title>"));
  api.get("/private", (req, res) => req.get("Cookie") ? res.json({ privateFixture: true }) : res.status(401).end());
  api.post("/private", (req, res) => {
    if (!req.get("Cookie")) { res.status(401).end(); return; }
    changes++; res.json({ changed: true });
  });
  foreign.get("/", (_req, res) => res.type("html").send("<title>Foreign fixture</title>"));
  const apiServer = await listen(api);
  const foreignServer = await listen(foreign);
  const trustedOrigin = origin(apiServer), foreignOrigin = origin(foreignServer);
  origins.add(trustedOrigin);
  try {
    await page.goto(trustedOrigin);
    expect(await page.evaluate(async () => (await fetch("/private", { method: "POST", credentials: "include" })).status)).toBe(200);
    expect(changes).toBe(1);
    await page.goto(foreignOrigin);
    const result = await page.evaluate(async endpoint => {
      const attempt = async options => { try { await fetch(endpoint, { credentials: "include", ...options }); return "unexpected readable response"; } catch (e) { return e.name; } };
      return [
        await attempt({ method: "GET" }),
        await attempt({ method: "POST", headers: { "Content-Type": "text/plain" }, body: "synthetic" }),
        await attempt({ method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer synthetic" }, body: "{}" }),
      ];
    }, trustedOrigin + "/private");
    expect(result).toEqual(["TypeError", "TypeError", "TypeError"]);
    expect(changes).toBe(1);
    expect(seen.some(row => row.origin === foreignOrigin && row.cookie && row.method === "GET")).toBe(true);
    expect(seen.some(row => row.origin === foreignOrigin && row.cookie && row.method === "POST")).toBe(true);
    expect(seen.some(row => row.origin === foreignOrigin && row.method === "OPTIONS")).toBe(true);
  } finally {
    await page.goto("about:blank");
    await close(apiServer); await close(foreignServer);
  }
});
