import { describe, expect, it } from "vitest";
import { cashCents, cashChangeDue } from "./cashTender";

describe("cash tender", () => {
  it("accepts currency and rejects anything else", () => {
    expect(cashCents("20")).toBe(2000);
    expect(cashCents("10.5")).toBe(1050);
    expect(cashCents("10.50")).toBe(1050);
    expect(cashCents(12.5)).toBe(1250);
    expect(cashCents("abc")).toBeNull();
    expect(cashCents("")).toBeNull();
    expect(cashCents("1.")).toBeNull();
    expect(cashCents("1.234")).toBeNull();
    expect(cashCents("-5")).toBeNull();
    expect(cashCents("10.50 ")).toBe(1050);
  });

  it("shows change only when the tender covers the server total", () => {
    expect(cashChangeDue("20.00", "10.50")).toEqual({ valid: true, change: "9.50", reason: null });
    expect(cashChangeDue("10.50", "10.50")).toEqual({ valid: true, change: "0.00", reason: null });
    expect(cashChangeDue("10", "10.50").reason).toBe("insufficient");
    expect(cashChangeDue("abc", "10.50").valid).toBe(false);
    expect(cashChangeDue("abc", "10.50").reason).toBe("invalid");
  });
});
