const PERSONAL_DELIVERY = new Set(["csr_delivery", "manual_delivery"]);

function booleanChecklist(value: Record<string, unknown> | null | undefined): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  if (!value) return next;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "boolean") next[key] = item;
  }
  return next;
}

/** Personal delivery progress only. It does not change payment, totals, inventory, or the order id. */
export function personalDeliveryProgress(input: {
  deliveryMethod: string | null | undefined;
  fulfillmentStatus: string | null | undefined;
  checklist: Record<string, unknown> | null | undefined;
  step: string;
  actorRole: string;
  actorIsAssignee: boolean;
}): { ok: true; checklist: Record<string, boolean> } | { ok: false; status: 403 | 409; error: string } {
  if (!PERSONAL_DELIVERY.has(input.deliveryMethod ?? "")) {
    return { ok: false, status: 409, error: "Personal delivery progress is only for a personal delivery." };
  }
  if (input.fulfillmentStatus !== "ready") {
    return { ok: false, status: 409, error: "Begin delivery after the order is ready." };
  }
  const privileged = input.actorRole === "admin" || input.actorRole === "global_admin" || input.actorRole === "supervisor";
  if (!privileged && !input.actorIsAssignee) {
    return { ok: false, status: 403, error: "Only the assigned CSR can update this delivery." };
  }
  const current = booleanChecklist(input.checklist);
  if (input.step === "depart") {
    return { ok: true, checklist: { ...current, departed: true } };
  }
  if (input.step === "arrive") {
    if (current.departed !== true) return { ok: false, status: 409, error: "Begin delivery before marking arrival." };
    return { ok: true, checklist: { ...current, departed: true, arrived: true } };
  }
  return { ok: false, status: 409, error: "Choose begin delivery or arrival." };
}
