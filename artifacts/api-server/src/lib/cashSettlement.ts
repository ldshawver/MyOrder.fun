/** Payment fields for a confirmed cash tender. Fulfillment stays on its own transition. */
export function cashPaymentUpdate(input: {
  dueCents: number;
  tenderedCents: number;
  changeCents: number;
  creditCents: number;
}) {
  return {
    paymentStatus: "paid" as const,
    paymentMethod: input.creditCents > 0 ? "customer_credit+cash" : "cash",
    selectedPaymentMethod: "cash" as const,
    amountTendered: (input.tenderedCents / 100).toFixed(2),
    changeGiven: (input.changeCents / 100).toFixed(2),
    remainingTenderAmount: (input.dueCents / 100).toFixed(2),
    paymentToken: null,
  };
}
