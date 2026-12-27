import { describe, expect, it } from "vitest";
import { deliveryContactPhone } from "../deliveryContactPhone";
import { normalizeUberPhone, UberPhoneValidationError } from "../uberDirect";

describe("courier contact normalization", () => {
  it.each(["9165550123", "(916) 555-0123", "916.555.0123", "1 916 555 0123", "+1 (916) 555-0123"])("normalizes %s", input => expect(deliveryContactPhone(input)).toBe("+19165550123"));
  it("accepts explicit foreign E.164 and does not infer other country prefixes", () => {
    expect(deliveryContactPhone("+44 7700 900123", "GB")).toBe("+447700900123");
    expect(deliveryContactPhone("07700900123", "GB")).toBeNull();
    expect(deliveryContactPhone("9165550123", "GB")).toBeNull();
  });
  it.each(["", "5550123", "+1", "91655501234", "0005550123", "9160550123", "9165550123 ext 2", "abc9165550123", "++19165550123", "916\n5550123", null, {}, 9165550123])("rejects malformed contact %s", input => expect(deliveryContactPhone(input)).toBeNull());
  it("distinguishes pickup and dropoff errors without echoing input", () => {
    expect(() => normalizeUberPhone("synthetic-invalid", "pickup")).toThrow(UberPhoneValidationError);
    expect(() => normalizeUberPhone("synthetic-invalid", "pickup")).toThrow(/store.*pickup contact/i);
    expect(() => normalizeUberPhone("synthetic-invalid", "dropoff")).toThrow(/delivery contact phone/i);
  });
});
