import { describe, expect, it } from "vitest";
import { DEFAULT_GLOBAL_CRAWLER_SETTINGS, DEFAULT_TENANT_CRAWLER_SETTINGS, resolveCrawlerPolicy, crawlerPolicyPermissionCeiling, tenantCrawlerSettings } from "../crawlerPolicy";

describe("crawler visibility policy", () => {
  it("fails closed for missing settings, non-production, and private routes", () => {
    for (const input of [
      { isPublicStorefront: true, settingsAvailable: false },
      { isPublicStorefront: true, settingsAvailable: true, environment: "staging" },
      { isPublicStorefront: false, settingsAvailable: true, environment: "production" },
    ]) {
      const result = resolveCrawlerPolicy({ ...input, global: { ...DEFAULT_GLOBAL_CRAWLER_SETTINGS, searchIndexingEnabled: true, searchFollowingEnabled: true, deindexingEnabled: false }, tenant: { ...DEFAULT_TENANT_CRAWLER_SETTINGS, searchIndexingEnabled: true, searchFollowingEnabled: true } });
      expect(result.searchIndexingEnabled).toBe(false);
      expect(result.searchFollowingEnabled).toBe(false);
      expect(result.robotsDirectives).toEqual(expect.arrayContaining(["noindex", "nofollow"]));
    }
  });

  it("requires independent global and tenant opt-in", () => {
    const globallyAllowed = { ...DEFAULT_GLOBAL_CRAWLER_SETTINGS, searchIndexingEnabled: true, searchFollowingEnabled: true, imageIndexingEnabled: true, searchPreviewsEnabled: true, publicSitemapEnabled: true, deindexingEnabled: false };
    const tenant = { ...DEFAULT_TENANT_CRAWLER_SETTINGS, searchIndexingEnabled: true, searchFollowingEnabled: true, imageIndexingEnabled: true, searchPreviewsEnabled: true, publicSitemapEnabled: true };
    expect(resolveCrawlerPolicy({ isPublicStorefront: true, environment: "production", settingsAvailable: true, global: globallyAllowed, tenant }).searchIndexingEnabled).toBe(true);
    expect(resolveCrawlerPolicy({ isPublicStorefront: true, environment: "production", settingsAvailable: true, global: { ...globallyAllowed, searchIndexingEnabled: false }, tenant }).searchIndexingEnabled).toBe(false);
  });

  it("exposes an opt-in ceiling separately from actual tenant policy without changing precedence", () => {
    const global = { ...DEFAULT_GLOBAL_CRAWLER_SETTINGS, searchIndexingEnabled: true, imageIndexingEnabled: true, deindexingEnabled: false };
    const input = { isPublicStorefront: true, environment: "production", settingsAvailable: true, global };
    expect(resolveCrawlerPolicy(input).searchIndexingEnabled).toBe(false);
    expect(crawlerPolicyPermissionCeiling(input)).toMatchObject({ searchIndexingEnabled: true, imageIndexingEnabled: true, aiTrainingCrawlingEnabled: false });
    expect(crawlerPolicyPermissionCeiling({ ...input, settingsAvailable: false })).toEqual(DEFAULT_TENANT_CRAWLER_SETTINGS);
    expect(crawlerPolicyPermissionCeiling({ ...input, global: { ...global, fullCrawlerRestrictionEnabled: true } })).toEqual(DEFAULT_TENANT_CRAWLER_SETTINGS);
    expect(crawlerPolicyPermissionCeiling({ ...input, environment: "staging" })).toEqual(DEFAULT_TENANT_CRAWLER_SETTINGS);
  });

  it("normalizes untrusted tenant envelopes to secure defaults", () => {
    expect(tenantCrawlerSettings({ crawlerVisibility: { searchIndexingEnabled: true, imageIndexingEnabled: "true" } })).toEqual({ ...DEFAULT_TENANT_CRAWLER_SETTINGS, searchIndexingEnabled: true });
  });
});
