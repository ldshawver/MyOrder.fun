import express from "express";
import https from "https";
import { PassThrough } from "node:stream";
import type { ClientRequest, IncomingMessage } from "node:http";
import { createProxyMiddleware } from "http-proxy-middleware";
import { browserOriginPolicy, browserOrigins } from "../browserOriginPolicy";
import supertest from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

const proxyHandler = vi.hoisted(() =>
  vi.fn((_req, res) => {
    res.status(204).end();
  }),
);

vi.mock("http-proxy-middleware", () => ({
  createProxyMiddleware: vi.fn(() => proxyHandler),
}));

import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
} from "../clerkProxyMiddleware";

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
  CLERK_PROXY_URL: process.env.CLERK_PROXY_URL,
  VITE_CLERK_PROXY_URL: process.env.VITE_CLERK_PROXY_URL,
};

function restoreEnv(name: keyof typeof originalEnv): void {
  const value = originalEnv[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function createApp() {
  const app = express();
  app.use(browserOriginPolicy(browserOrigins({ NODE_ENV: "production" })));
  app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());
  app.use(CLERK_PROXY_PATH, (_req, res) => {
    res.status(418).json({ proxied: false });
  });
  return app;
}

afterEach(() => {
  restoreEnv("NODE_ENV");
  restoreEnv("CLERK_SECRET_KEY");
  restoreEnv("CLERK_PROXY_URL");
  restoreEnv("VITE_CLERK_PROXY_URL");
  proxyHandler.mockClear();
  vi.restoreAllMocks();
});

describe("clerkProxyMiddleware", () => {
  it("routes only trusted browser session touch through the actual proxy and strips upstream CORS", async () => {
    process.env.NODE_ENV = "production";
    process.env.CLERK_SECRET_KEY = "synthetic";
    const app = createApp();
    const trusted = await supertest(app).post(CLERK_PROXY_PATH + "/v1/client/sessions/synthetic/touch").set("Origin", "https://myorder.fun").set("Cookie", "__session=synthetic").send({});
    expect(trusted.status).toBe(204);
    expect(trusted.headers["access-control-allow-origin"]).toBe("https://myorder.fun");
    const foreign = await supertest(app).post(CLERK_PROXY_PATH + "/v1/client/sessions/synthetic/touch").set("Origin", "https://untrusted-example.invalid").set("Cookie", "__session=synthetic").send({});
    expect(foreign.status).toBe(403);
    expect(foreign.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(proxyHandler).toHaveBeenCalledOnce();
    const config = vi.mocked(createProxyMiddleware).mock.calls.at(-1)![0];
    const response = { headers: { "access-control-allow-origin": "https://untrusted-example.invalid", "access-control-allow-credentials": "true", vary: "Accept-Encoding" } };
    config.on!.proxyRes!(response as unknown as IncomingMessage, {} as never, {} as never);
    expect(response.headers).toEqual({ vary: "Accept-Encoding, Origin" });
  });

  it("preserves exact OAuth GET redirect and documented Apple navigation form, without foreign CORS", async () => {
    process.env.NODE_ENV = "production";
    process.env.CLERK_SECRET_KEY = "synthetic";
    const upstream = vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, callback: (response: IncomingMessage) => void) => {
      const streamed = new PassThrough();
      const response = Object.assign(new PassThrough(), { statusCode: 302, headers: { location: "/sign-in", "set-cookie": ["synthetic=session; Secure"], "access-control-allow-origin": "*" } });
      queueMicrotask(() => { callback(response as unknown as IncomingMessage); response.end(); });
      expect(options.path).toMatch(/^\/v1\/oauth_callback(?:\?|$)/);
      return streamed as unknown as ClientRequest;
    }) as typeof https.request);
    const app = createApp();
    const get = await supertest(app).get(CLERK_PROXY_PATH + "/v1/oauth_callback?code=synthetic").set("Sec-Fetch-Site", "cross-site");
    expect(get.status).toBe(302);
    expect(get.headers.location).toBe("/sign-in");
    expect(get.headers["access-control-allow-origin"]).toBeUndefined();
    const apple = await supertest(app).post(CLERK_PROXY_PATH + "/v1/oauth_callback").set("Origin", "https://appleid.apple.com").set("Sec-Fetch-Mode", "navigate").set("Sec-Fetch-Dest", "document").type("form").send({ code: "synthetic", state: "synthetic" });
    expect(apple.status).toBe(302);
    expect(apple.headers["access-control-allow-origin"]).toBeUndefined();
    const options = upstream.mock.calls[1]![0] as https.RequestOptions;
    expect(options.headers).toMatchObject({ "content-type": expect.stringContaining("application/x-www-form-urlencoded") });
    const fake = await supertest(app).post(CLERK_PROXY_PATH + "/v1/oauth_callback/anything").set("Origin", "https://appleid.apple.com").set("Sec-Fetch-Mode", "navigate").set("Sec-Fetch-Dest", "document").type("form").send({ code: "synthetic" });
    expect(fake.status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("proxies Clerk bootstrap requests in development when proxy configuration is explicit", async () => {
    process.env.NODE_ENV = "development";
    process.env.CLERK_SECRET_KEY = "test-secret";
    process.env.CLERK_PROXY_URL = "https://dev.example.test/api/__clerk";

    const response = await supertest(createApp()).get(
      `${CLERK_PROXY_PATH}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
    );

    expect(response.status).toBe(204);
    expect(proxyHandler).toHaveBeenCalledOnce();
  });

  it("proxies in development when the secret key itself is explicitly configured", async () => {
    process.env.NODE_ENV = "development";
    process.env.CLERK_SECRET_KEY = "test-secret";
    delete process.env.CLERK_PROXY_URL;
    delete process.env.VITE_CLERK_PROXY_URL;

    const response = await supertest(createApp()).get(
      `${CLERK_PROXY_PATH}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
    );

    expect(response.status).toBe(204);
    expect(proxyHandler).toHaveBeenCalledOnce();
  });

  it("falls through in development when no proxy configuration is present", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_PROXY_URL;
    delete process.env.VITE_CLERK_PROXY_URL;

    const response = await supertest(createApp()).get(
      `${CLERK_PROXY_PATH}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
    );

    expect(response.status).toBe(418);
    expect(proxyHandler).not.toHaveBeenCalled();
  });

  it("does not proxy without the secret required by the Clerk upstream", async () => {
    process.env.NODE_ENV = "development";
    delete process.env.CLERK_SECRET_KEY;
    process.env.CLERK_PROXY_URL = "https://dev.example.test/api/__clerk";

    const response = await supertest(createApp()).get(
      `${CLERK_PROXY_PATH}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
    );

    expect(response.status).toBe(418);
    expect(proxyHandler).not.toHaveBeenCalled();
  });
});
