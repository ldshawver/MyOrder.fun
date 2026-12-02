/** Operational closure is independent from payment, fulfillment and balances. */
export const PAYMENT_REVIEW_CLOSED = "closed_for_payment_review";
export const isClosedForPaymentReview = (order: { status: string }) => order.status === PAYMENT_REVIEW_CLOSED;
