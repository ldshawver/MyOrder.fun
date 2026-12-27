import { useState } from "react";
import { useAuth } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { PayPalCheckoutButton } from "@/components/PayPalCheckoutButton";
import { Button } from "@/components/ui/button";

type Summary = {
  amount: string; currency: string; state: string;
  handoff?: { consented: boolean; expiresAt: string; terms: string;
    items: Array<{ name: string; quantity: number; unitPrice: number }>;
    subtotal: number; discount: number; tax: number; total: number;
    pickup: { pickupAt: string; mode: "immediate" | "scheduled"; timeZone: string; locationName?: string | null } | null;
    orderId: number | null;
  };
};
const money = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value);

export default function PaymentHandoff({ attemptId }: { attemptId: number }) {
  const { getToken, sessionId } = useAuth();
  const [, navigate] = useLocation();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [abandoned, setAbandoned] = useState(false);
  const endpoint = `/api/payments/paypal/attempts/${attemptId}`;
  const query = useQuery({
    queryKey: ["speed-payment-handoff", sessionId, attemptId],
    enabled: !!sessionId,
    queryFn: async ({ signal }) => {
      const token = await getToken();
      const response = await fetch(endpoint, { signal, cache: "no-store", credentials: "same-origin", headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!response.ok) throw new Error("Payment link unavailable for this account.");
      const summary = await response.json() as Summary;
      if (!summary.handoff) throw new Error("Payment handoff unavailable.");
      return summary;
    },
    refetchInterval: query => ["finalized", "cancelled"].includes(query.state.data?.state ?? "") ? false : 5000,
    retry: false,
  });
  const summary = query.data;
  const handoff = summary?.handoff;
  async function consent() {
    if (!accepted || busy) return;
    setBusy(true); setError("");
    try {
      const token = await getToken();
      const response = await fetch(`${endpoint}/consent`, { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ acceptedAllSalesFinal: true }) });
      if (!response.ok) throw new Error("Payment handoff can no longer be confirmed. Ask staff for a new link.");
      await query.refetch();
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to confirm checkout."); }
    finally { setBusy(false); }
  }
  if (query.isLoading || !sessionId) return <p role="status">Loading your payment link…</p>;
  if (query.isError || !summary || !handoff) return <section className="mx-auto max-w-xl space-y-4 p-6"><h1 className="text-xl font-semibold">Payment link unavailable</h1><p role="alert">Sign in with the member account selected at the register, or ask staff for a new payment link.</p><Button onClick={() => navigate("/catalog")}>Return to catalogue</Button></section>;
  if (summary.state === "finalized" && handoff.orderId) return <section className="mx-auto max-w-xl space-y-4 p-6"><h1 className="text-xl font-semibold">Payment confirmed</h1><Button onClick={() => navigate(`/orders/${handoff.orderId}`)}>View paid order</Button></section>;
  const expired = summary.state === "prepared" && Date.parse(handoff.expiresAt) <= Date.now();
  if (expired || abandoned || summary.state === "cancelled") return <section className="mx-auto max-w-xl space-y-4 p-6"><h1 className="text-xl font-semibold">Payment link no longer valid</h1><p>Ask staff for a new payment link. Do not pay this link again.</p><Button onClick={() => navigate("/catalog")}>Return to catalogue</Button></section>;
  return <section className="mx-auto max-w-xl space-y-4 rounded-xl border bg-card p-6">
    <h1 className="text-2xl font-semibold">Review your order before payment</h1>
    <ul className="divide-y">{handoff.items.map((item, index) => <li key={index} className="flex justify-between py-2"><span>{item.quantity} × {item.name}</span><span>{money(item.quantity * item.unitPrice)}</span></li>)}</ul>
    <div className="space-y-1 text-sm"><div className="flex justify-between"><span>Merchandise</span><span>{money(handoff.subtotal)}</span></div>{handoff.discount > 0 && <p>Discount applied: {money(handoff.discount)}</p>}<div className="flex justify-between"><span>Tax</span><span>{money(handoff.tax)}</span></div><div className="flex justify-between font-bold"><span>Total due</span><span>{money(handoff.total)}</span></div></div>
    {handoff.pickup && <p>Pickup: {handoff.pickup.locationName ? `${handoff.pickup.locationName} · ` : ""}{handoff.pickup.mode === "immediate" ? "As soon as available" : new Date(handoff.pickup.pickupAt).toLocaleString("en-US", { timeZone: handoff.pickup.timeZone })}</p>}
    {!handoff.consented && <><label className="flex gap-2"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />{handoff.terms}</label><Button disabled={!accepted || busy} onClick={() => void consent()}>Confirm and select payment</Button></>}
    {handoff.consented && ["prepared", "created"].includes(summary.state) && <PayPalCheckoutButton prepareAttempt={async () => attemptId} checkoutIntent={`speed-handoff-${attemptId}`} eligibilityAmount={Number(summary.amount)} getToken={getToken} onCaptured={orderId => navigate(`/orders/${orderId}`)} onAbandoned={id => { if (id === attemptId) setAbandoned(true); else void query.refetch(); }} />}
    {handoff.consented && !["prepared", "created"].includes(summary.state) && <p role="status">Payment is being verified. Do not submit another payment. Check with staff if it stays pending.</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
