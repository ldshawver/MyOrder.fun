export function deliveryUpdateLabel(input: {
  deliveryMethod?: string | null;
  fulfillmentStatus?: string | null;
  departedAt?: Date | string | null;
  departed?: boolean | null;
  arrived?: boolean | null;
  courierStatus?: string | null;
  courierState?: string | null;
}): string | null {
  const method = input.deliveryMethod;
  if (method !== "csr_delivery" && method !== "uber_direct" && method !== "manual_delivery") return null;
  const state = (input.fulfillmentStatus ?? "").toLowerCase();
  const courier = input.courierStatus || input.courierState || "";
  if (state === "completed" || state === "delivered" || courier === "delivered") return "Delivered.";
  if (method === "csr_delivery" || method === "manual_delivery") {
    if (input.arrived) return "Your order has arrived.";
    if (input.departed || input.departedAt) return "Your order is on the way to you.";
    if (state === "ready") return "Your order is ready for delivery.";
    return "Your order is being prepared for delivery.";
  }
  const uberLabels: Record<string, string> = {
    pending: "Courier requested",
    pickup: "Courier is on the way to the store",
    picked_up: "Order picked up",
    dropoff: "Courier is on the way to you",
    canceled: "Courier canceled",
    awaiting_staff_request: "Waiting for the store to request a driver",
    delivery_create_pending: "Driver request is going out",
    delivery_created: "Driver requested",
    payment_pending: "Delivery starts after payment",
    reconciliation_required: "Driver status is being checked",
  };
  if (uberLabels[courier]) return uberLabels[courier];
  if (state === "ready") return "Ready for the driver.";
  return "Delivery updates appear here as the order moves.";
}
