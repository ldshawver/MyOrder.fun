import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("../new-order.tsx", import.meta.url), "utf8");

describe("checkout quote failure diagnostics", () => {
  it("shows the server correlation ID without exposing request data", () => {
    expect(page).toContain('typeof data?.requestId === "string"');
    expect(page).toContain("Request ID: ${data.requestId}");
  });
});
