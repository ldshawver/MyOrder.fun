/**
 * A confirmed cash payment asks the existing POS bridge to open the drawer.
 * A replay of the same payment does not ask again. Print stays off unless the
 * process flag is on, so staging does not call the live bridge.
 */
export function cashDrawerPlan(input: { idempotentReplay: boolean; printEnabled: boolean }): {
  request: boolean;
  dispatch: boolean;
  reason: string | null;
} {
  if (input.idempotentReplay) return { request: false, dispatch: false, reason: null };
  if (!input.printEnabled) return { request: true, dispatch: false, reason: "print_disabled" };
  return { request: true, dispatch: true, reason: null };
}
