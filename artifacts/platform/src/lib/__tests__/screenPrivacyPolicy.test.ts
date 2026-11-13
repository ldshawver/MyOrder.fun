import { describe, expect, it } from "vitest";
import { isSensitiveScreenPath, shouldProtectScreen } from "../screenPrivacyPolicy";

describe("screen privacy route policy", () => {
  it("keeps the feature disabled in off mode", () => {
    expect(shouldProtectScreen("off", "/orders/132")).toBe(false);
  });

  it("protects designated sensitive routes without hiding public catalogue pages", () => {
    for (const path of ["/checkout", "/orders", "/orders/132", "/staff", "/account", "/admin/reports", "/global-admin/audit"]) {
      expect(isSensitiveScreenPath(path)).toBe(true);
      expect(shouldProtectScreen("sensitive", path)).toBe(true);
    }
    expect(shouldProtectScreen("sensitive", "/catalog")).toBe(false);
  });

  it("protects every authenticated application path in all mode", () => {
    expect(shouldProtectScreen("all", "/catalog")).toBe(true);
    expect(shouldProtectScreen("all", "/ai-concierge")).toBe(true);
  });
});
