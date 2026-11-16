import { describe, expect, it } from "vitest";
import { personalDeliveryProgress } from "../personalDeliveryProgress";

describe("personal delivery progress", () => {
  const ready = {
    deliveryMethod: "csr_delivery",
    fulfillmentStatus: "ready",
    checklist: { sealedDiscreet: true },
    actorRole: "csr",
    actorIsAssignee: true,
  };

  it("starts delivery without dropping an existing checklist flag", () => {
    const result = personalDeliveryProgress({ ...ready, step: "depart" });
    expect(result).toEqual({ ok: true, checklist: { sealedDiscreet: true, departed: true } });
  });

  it("repeats begin delivery without adding payment or identity fields", () => {
    const first = personalDeliveryProgress({ ...ready, step: "depart" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const again = personalDeliveryProgress({ ...ready, checklist: first.checklist, step: "depart" });
    expect(again).toEqual({ ok: true, checklist: { sealedDiscreet: true, departed: true } });
    expect(again.ok && again.checklist).not.toHaveProperty("paymentStatus");
    expect(again.ok && again.checklist).not.toHaveProperty("total");
  });

  it("requires begin delivery before arrival and refuses other methods", () => {
    expect(personalDeliveryProgress({ ...ready, step: "arrive" }).ok).toBe(false);
    const arrived = personalDeliveryProgress({ ...ready, checklist: { departed: true }, step: "arrive" });
    expect(arrived).toEqual({ ok: true, checklist: { departed: true, arrived: true } });
    expect(personalDeliveryProgress({ ...ready, deliveryMethod: "uber_direct", step: "depart" })).toMatchObject({ ok: false, status: 409 });
    expect(personalDeliveryProgress({ ...ready, fulfillmentStatus: "in_progress", step: "depart" })).toMatchObject({ status: 409 });
    expect(personalDeliveryProgress({ ...ready, actorIsAssignee: false, step: "depart" })).toMatchObject({ status: 403 });
    expect(personalDeliveryProgress({ ...ready, actorRole: "supervisor", actorIsAssignee: false, step: "depart" }).ok).toBe(true);
    expect(personalDeliveryProgress({ ...ready, step: "refund" })).toMatchObject({ status: 409 });
  });
});
