import type { ProviderOrder } from "./provider";

export function classifyPaymentHold(remote: ProviderOrder, local: {
  providerOrderId: string;
  amount: string;
  currency: string;
  merchantId: string;
  localCapture: boolean;
  paymentStatus: string;
}) {
  if (local.localCapture || local.paymentStatus !== "unpaid") return "paid_or_capture_hold";
  if (!local.merchantId || remote.payeeMerchantId !== local.merchantId || remote.id !== local.providerOrderId ||
    remote.amount.value !== local.amount || remote.amount.currency !== local.currency) return "identity_mismatch";
  if (remote.capture || remote.status === "COMPLETED") return "paid_or_capture_hold";
  if (remote.status !== "VOIDED" || remote.noProviderAuthorization !== true) return "unresolved_hold";
  // Preview is never approval or authorization to change inventory.
  return "terminal_uncaptured_review_candidate";
}
