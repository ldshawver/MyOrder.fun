import { describe, expect, it } from "vitest";
import { quotedArrival, readUberCourierDisplay } from "../staffCourierDisplay";

describe("staff courier display", () => {
  it("keeps a driver name and arrival and drops phone-like names", () => {
    const display = readUberCourierDisplay({
      courier: { name: "Avery Cole", phone_number: "secret", location: { lat: 1 }, vehicle: { license_plate: "hidden" } },
      dropoff_eta: "2026-11-15T19:30:00.000Z",
      dropoff: { street: "hidden" },
    });
    expect(display).toEqual({ driverName: "Avery Cole", arrivalAt: "2026-11-15T19:30:00.000Z" });
    expect(display).not.toHaveProperty("phone_number");
    expect(display).not.toHaveProperty("location");
    expect(readUberCourierDisplay({ courier: { name: "5551234567" } }).driverName).toBeNull();
    expect(quotedArrival({ dropoffEta: "2026-11-15T19:00:00.000Z" })).toBe("2026-11-15T19:00:00.000Z");
    expect(quotedArrival({})).toBeNull();
  });
});
