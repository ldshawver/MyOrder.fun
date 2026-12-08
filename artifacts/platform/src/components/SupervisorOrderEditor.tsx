import { CloseForPaymentReview, PaymentReviewStatus } from "./CloseForPaymentReview";
import { OrderItemsCorrection } from "./OrderItemsCorrection";
import { RefundReturnPanel } from "./RefundReturnPanel";
import { useState } from "react";
import { Link } from "wouter";
import type { Order } from "@workspace/api-client-react";

const terminal = new Set(["completed", "cancelled", "canceled", "refunded", "voided", "archived", "closed", "delivered", "closed_for_payment_review"]);

export function SupervisorOrderEditor({ order, getToken, onSaved }: {
  order: Order; getToken: () => Promise<string | null>; onSaved: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState(order.notes ?? "");
  const [minutes, setMinutes] = useState("");
  const [reason, setReason] = useState("");
  const [targetStatus, setTargetStatus] = useState("");
  const [statusConfirmed, setStatusConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = terminal.has(order.status) || terminal.has(order.fulfillmentStatus ?? "");
  const notesChanged = notes.trim() !== (order.notes ?? "");
  const validMinutes = /^\d{1,4}$/.test(minutes) && Number(minutes) >= 1 && Number(minutes) <= 1440;
  const changed = notesChanged || (!closed && validMinutes);

  async function save() {
    setBusy(true); setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error("Please sign in again before saving.");
      const response = await fetch(`/api/admin/orders/${order.id}/details`, {
        method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedUpdatedAt: order.updatedAt, reason: reason.trim(),
          ...(notesChanged ? { notes: notes.trim() } : {}),
          ...(!closed && validMinutes ? { promisedMinutes: Number(minutes) } : {}),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Could not save the order edit.");
      await onSaved(); setOpen(false); setReason(""); setMinutes("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the order edit."); }
    finally { setBusy(false); }
  }

  async function changeStatus() {
    if (!statusConfirmed || !targetStatus || reason.trim().length < 3) return;
    setBusy(true); setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error("Please sign in again.");
      const response = await fetch(`/api/admin/orders/${order.id}/state`, { method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: targetStatus, expectedUpdatedAt: order.updatedAt, reason: reason.trim() }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Status change was rejected.");
      await onSaved(); setTargetStatus(""); setStatusConfirmed(false); setOpen(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Status change was rejected."); }
    finally { setBusy(false); }
  }

  return <div className="mt-3 rounded-lg border border-border p-3" data-testid={`supervisor-editor-${order.id}`}>
    <button type="button" className="text-sm font-semibold underline" aria-expanded={open} disabled={busy}
      onClick={() => { if (!open) { setNotes(order.notes ?? ""); setMinutes(""); setTargetStatus(""); setStatusConfirmed(false); setError(null); } setOpen(!open); }}>
      {open ? "Hide order editing" : "Edit order details"}
    </button>
    {open && <div className="mt-3 space-y-3">
      <label className="block text-sm">Customer-visible order note
        <textarea className="mt-1 w-full rounded border bg-background p-2" maxLength={2000} value={notes}
          onChange={event => setNotes(event.target.value)} disabled={busy} />
      </label>
      {!closed && <label className="block text-sm">Ready in minutes from now (optional)
        <input type="number" min={1} max={1440} step={1} value={minutes} disabled={busy}
          onChange={event => setMinutes(event.target.value)} className="mt-1 w-full rounded border bg-background p-2" />
      </label>}
      <label className="block text-sm">Reason for edit (required)
        <input className="mt-1 w-full rounded border bg-background p-2" maxLength={500} value={reason}
          onChange={event => { setReason(event.target.value); setStatusConfirmed(false); }} disabled={busy} />
      </label>
      <button type="button" onClick={() => void save()} disabled={busy || !changed || reason.trim().length < 3 || (!!minutes && !validMinutes)}
        className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50">
        {busy ? "Saving…" : "Save note / ready time"}
      </button>
      {order.status === "closed_for_payment_review" && <p role="status" className="text-sm text-amber-300">Closed for payment review. Payment and stock allocations remain unresolved. Review the payment evidence before any settlement.</p>}
      {order.status === "closed_for_payment_review" && (order.selectedPaymentMethod ?? order.paymentMethod)?.startsWith("paypal") && <PaymentReviewStatus order={order} getToken={getToken} />}
      {!closed && order.paymentStatus === "unpaid" && <details className="space-y-2">
        <summary className="cursor-pointer text-sm font-medium">Payment review closure options</summary>
        <CloseForPaymentReview key={`${order.id}:${order.updatedAt}`} order={order} getToken={getToken} onSaved={onSaved} />
      </details>}
      <fieldset disabled={busy || order.status === "closed_for_payment_review"} className="space-y-2 border-t pt-3">
        <legend className="text-sm font-semibold">Order status</legend>
        <label className="block text-sm">New status
          <select className="mt-1 w-full rounded border bg-background p-2" value={targetStatus}
            onChange={event => { setTargetStatus(event.target.value); setStatusConfirmed(false); }}>
            <option value="">Select a status</option><option value="cancelled">Cancelled</option><option value="voided">Voided</option>
            <option value="archived">Archived</option><option value="completed">Completed (payment required)</option>
            <option value="reconciliation_required">Needs reconciliation</option>
          </select>
        </label>
        {targetStatus && <label className="flex gap-2 text-sm"><input type="checkbox" checked={statusConfirmed}
          onChange={event => setStatusConfirmed(event.target.checked)} />Confirm changing order #{order.id} to {targetStatus.replaceAll("_", " ")}.</label>}
        <button type="button" className="rounded border px-3 py-2 text-sm disabled:opacity-50" onClick={() => void changeStatus()}
          disabled={busy || !targetStatus || !statusConfirmed || reason.trim().length < 3}>Apply order status</button>
        <p className="text-xs text-muted-foreground">Paid orders require refunds; pending digital payments require reconciliation. Record any cash already collected before cancelling. Status changes never invent a payment or refund.</p>
      </fieldset>
      {!busy && order.status !== "closed_for_payment_review" && <OrderItemsCorrection key={`${order.id}:${order.updatedAt}`} order={order} reason={reason} notes={notes} getToken={getToken} onSaved={onSaved} />}
      {order.paymentStatus !== "unpaid" && <><RefundReturnPanel order={order} getToken={getToken} onDone={() => { void onSaved(); }} />
        <Link className="block text-sm underline" href="/orders/new">Add additional items as a new sale</Link></>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>}
  </div>;
}
