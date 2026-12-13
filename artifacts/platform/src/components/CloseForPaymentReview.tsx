import { useState } from "react";
import type { Order } from "@workspace/api-client-react";

export function CloseForPaymentReview({ order, getToken, onSaved }: {
  order: Order; getToken: () => Promise<string | null>; onSaved: () => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function close() {
    if (!confirmed || reason.trim().length < 3 || busy) return;
    setBusy(true); setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error("Please sign in again.");
      const response = await fetch(`/api/admin/orders/${order.id}/close-payment-review`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedUpdatedAt: order.updatedAt, reason: reason.trim(), acknowledgeUnresolvedPayment: true }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Could not close this order for payment review.");
      await onSaved();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not close for review."); }
    finally { setBusy(false); }
  }
  return <fieldset disabled={busy} className="space-y-2 rounded border border-amber-500/40 p-3" aria-label="Close for payment review">
    <legend className="text-sm font-semibold">Close for payment review</legend>
    <p className="text-xs">For local pickup orders only. Remove this order from active work. Its payment status, amounts, payment attempts and stock allocations remain unchanged. This does not record cash, charge, refund, cancel or forgive an amount.</p>
    <label className="block text-sm">Payment review reason
      <input className="mt-1 w-full rounded border bg-background p-2" maxLength={500} value={reason} onChange={event => { setReason(event.target.value); setConfirmed(false); }} />
    </label>
    <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />I understand payment remains unresolved and must be reviewed separately.</label>
    <button type="button" className="rounded border px-3 py-2 text-sm disabled:opacity-50" disabled={busy || !confirmed || reason.trim().length < 3} onClick={() => void close()}>{busy ? "Closing for review…" : "Close for payment review"}</button>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </fieldset>;
}

/** Reconciliation is read-only on the server for review-closed orders. */
export function PaymentReviewStatus({ order, getToken }: { order: Order; getToken: () => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [pickupConfirmed, setPickupConfirmed] = useState(false);
  async function check() {
    setBusy(true); setResult(null);
    try {
      const token = await getToken();
      if (!token) throw new Error("Please sign in again.");
      const response = await fetch(`/api/admin/payments/paypal/orders/${order.id}/reconciliation`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Could not check the provider status.");
      setResult(`PayPal: ${body.providerState}. This order remains closed for payment review; no settlement was recorded.`);
    } catch (error) { setResult(error instanceof Error ? error.message : "Could not check payment status."); }
    finally { setBusy(false); }
  }
  async function recover() {
    if (reason.trim().length < 3) return;
    setBusy(true); setResult(null);
    try {
      const token = await getToken(); if (!token) throw new Error("Please sign in again.");
      const response = await fetch(`/api/admin/payments/paypal/orders/${order.id}/recover-closed-review`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ reason: reason.trim() }) });
      const body = await response.json().catch(() => ({})); if (!response.ok) throw new Error(body.error ?? "Could not record verified payment.");
      setResult(body.status === "already_recorded" ? "Already recorded. Paid · Inventory review pending." : "Paid · Inventory review pending. Fulfillment remains closed.");
    } catch (error) { setResult(error instanceof Error ? error.message : "Could not record verified payment."); }
    finally { setBusy(false); }
  }
  async function completeInventoryReview() {
    if (!pickupConfirmed || reason.trim().length < 3) return;
    setBusy(true); setResult(null);
    try {
      const token = await getToken(); if (!token) throw new Error("Please sign in again.");
      const response = await fetch(`/api/admin/payments/paypal/orders/${order.id}/complete-inventory-review`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pickupConfirmed: true, reason: reason.trim() }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Could not complete the inventory review.");
      setResult(body.replayed ? "Inventory review was already completed." : "Pickup confirmed. Inventory review and fulfillment are complete.");
    } catch (error) { setResult(error instanceof Error ? error.message : "Could not complete the inventory review."); }
    finally { setBusy(false); }
  }
  return <div className="space-y-2">
    <button type="button" disabled={busy} className="rounded border px-3 py-2 text-sm" onClick={() => void check()}>{busy ? "Checking payment status…" : "Check PayPal status (read only)"}</button>
    <label className="block text-sm">Recovery audit reason<input value={reason} onChange={event => setReason(event.target.value)} maxLength={500} className="mt-1 w-full rounded border bg-background p-2" /></label>
    <button type="button" disabled={busy || reason.trim().length < 3} className="rounded border border-amber-500/50 px-3 py-2 text-sm" onClick={() => void recover()}>{busy ? "Recording…" : "Record verified PayPal payment"}</button>
    {order.paymentStatus === "paid" && <fieldset className="space-y-2 rounded border border-emerald-500/40 p-3" aria-label="Complete inventory review">
      <legend className="text-sm font-semibold">Complete inventory review</legend>
      <p className="text-xs">Use only after pickup actually occurred. This records the missing reservation-backed stock sale once and completes fulfillment; it never charges PayPal again.</p>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={pickupConfirmed} onChange={event => setPickupConfirmed(event.target.checked)} />I explicitly confirm the customer has picked up this order.</label>
      <button type="button" disabled={busy || !pickupConfirmed || reason.trim().length < 3} className="rounded border border-emerald-500/50 px-3 py-2 text-sm" onClick={() => void completeInventoryReview()}>{busy ? "Completing…" : "Confirm pickup and complete inventory review"}</button>
    </fieldset>}
    {result && <p role="status" className="text-sm">{result}</p>}
  </div>;
}
