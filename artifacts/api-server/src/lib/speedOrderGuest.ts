// A non-login customer record preserves order ownership and tenant accounting.
export function speedOrderGuestClerkId(tenantId: number) {
  return `pending_speed_order_guest:${tenantId}`;
}
