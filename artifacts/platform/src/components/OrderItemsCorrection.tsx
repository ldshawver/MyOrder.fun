import { useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import type { Order } from "@workspace/api-client-react";

type Product = { id: number; optionId: number; name: string; price: number };
type Line = { catalogItemId: number; optionId?: number | null; name: string; quantity: number };
type Pickup = { locationId: number; locationName: string; configured: boolean; immediateAvailable: boolean; slots: { at: string; label: string }[] };
type Context = { items: Line[]; replacesOrderId: number | null; replacementOrderId: number | null; updatedAt: string; blockedReason: string | null; tipAmount: number; couponCode: string };
type Conversion = { checkoutConversionToken?: string; conversionToken: string; confirmation: { acceptedAllSalesFinal: true; confirmedAt: string; legalDisclaimerText: string } };
type Review = { conversion: Conversion; quote: { finalAmountDue: number; tenderDue: number; customerTax: number; checkoutTaxQuoteToken: string } };

export function OrderItemsCorrection({ order, reason, notes, getToken, onSaved }: {
  order: Order; reason: string; notes: string; getToken: () => Promise<string | null>; onSaved: () => Promise<void>;
}) {
  const [, navigate] = useLocation();
  const [lines, setLines] = useState<Line[]>(() => order.items.map(item => ({ catalogItemId: item.catalogItemId, name: item.catalogItemName, quantity: item.quantity })));
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [context, setContext] = useState<Context | null>(null);
  const [locations, setLocations] = useState<Pickup[]>([]);
  const [locationId, setLocationId] = useState<number | null>(order.pickupLocationId ?? null);
  const [pickupAt, setPickupAt] = useState("");
  const [method, setMethod] = useState((order.selectedPaymentMethod ?? order.paymentMethod)?.includes("paypal") ? "paypal" : "cash");
  const [tip, setTip] = useState("0.00");
  const [coupon, setCoupon] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paymentResult, setPaymentResult] = useState<string | null>(null);
  const request = useCallback(async <T,>(path: string, init: RequestInit = {}, delegated = false): Promise<T> => {
    const token = await getToken();
    if (!token) throw new Error("Please sign in again.");
    const response = await fetch(path, { ...init, headers: { Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(delegated ? { "X-Speed-Order-Member-Id": String(order.customerId) } : {}), ...init.headers } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message ?? body.error ?? "The correction could not be completed.");
    return body as T;
  }, [getToken, order.customerId]);

  useEffect(() => {
    const controller = new AbortController();
    void request<Context>(`/api/admin/orders/${order.id}/correction-context`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setContext(value); setLines(value.items); setTip(value.tipAmount.toFixed(2)); setCoupon(value.couponCode); } })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load correction controls."); });
    return () => controller.abort();
  }, [order.id, request]);
  useEffect(() => {
    if (!context || context.blockedReason) return;
    const controller = new AbortController();
    void request<{ locations: Pickup[] }>("/api/orders/pickup-availability", { signal: controller.signal,
      headers: { "X-Order-Correction": encodeURIComponent(JSON.stringify({ orderId: order.id, expectedUpdatedAt: order.updatedAt, reason: "Preparing order correction" })) },
    }, true)
      .then(value => {
        if (controller.signal.aborted) return;
        const available = value.locations.filter(location => location.configured);
        setLocations(available);
        const selected = available.find(location => location.locationId === order.pickupLocationId) ?? available[0];
        setLocationId(selected?.locationId ?? null);
        setPickupAt(selected?.slots.some(slot => slot.at === order.pickupAt) ? order.pickupAt! : selected?.immediateAvailable ? "immediate" : "");
      }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load pickup times."); });
    return () => controller.abort();
  }, [context, request, order.pickupLocationId, order.pickupAt, order.id, order.updatedAt]);
  useEffect(() => {
    if (!context || context.blockedReason) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void request<{ items: Product[] }>(`/api/admin/orders/edit-catalog?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setProducts(value.items); })
        .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Product search failed."); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, context, request]);
  useEffect(() => { setReview(null); setAccepted(false); }, [lines, method, tip, coupon, pickupAt, locationId, reason, notes]);

  const selected = locations.find(location => location.locationId === locationId);
  const validPickup = !!selected && (pickupAt === "immediate" ? selected.immediateAvailable : selected.slots.some(slot => slot.at === pickupAt));
  const validLines = lines.length > 0 && lines.length <= 100 && lines.every(line => Number.isSafeInteger(line.quantity) && line.quantity > 0 && line.quantity <= 10000);
  const validTip = /^\d{1,4}(\.\d{1,2})?$/.test(tip) && Number(tip) <= 1000;
  const changed = JSON.stringify(lines.map(({ catalogItemId, optionId, quantity }) => ({ catalogItemId, optionId: optionId ?? null, quantity }))) !== JSON.stringify((context?.items ?? order.items).map(item => ({ catalogItemId: item.catalogItemId, optionId: "optionId" in item ? item.optionId ?? null : null, quantity: item.quantity })))
    || method !== (order.selectedPaymentMethod ?? order.paymentMethod)
    || Number(tip) !== context?.tipAmount || coupon.trim().toUpperCase() !== (context?.couponCode ?? "").toUpperCase()
    || locationId !== order.pickupLocationId || pickupAt !== (order.pickupAt ?? "immediate");
  const revisionMatches = context?.updatedAt === order.updatedAt;
  const correctionHeaders = () => ({ "X-Order-Correction": encodeURIComponent(JSON.stringify({ orderId: order.id, expectedUpdatedAt: order.updatedAt, reason: reason.trim() })) });
  const cart = () => lines.map(({ catalogItemId, optionId, quantity }) => optionId ? { optionId, quantity } : { catalogItemId, quantity });

  async function prepare() {
    setBusy(true); setError(null); setReview(null);
    try {
      const confirmation = { acceptedAllSalesFinal: true, confirmedAt: new Date().toISOString(), legalDisclaimerText: "All sales are final. The customer reviewed the corrected items, quantities, server pricing and pickup information." };
      const conversion = await request<Conversion>("/api/cart/convert", { method: "POST", headers: correctionHeaders(), body: JSON.stringify({ items: cart(), confirmation }) }, true);
      const quote = await request<Review["quote"]>("/api/checkout/quote", { method: "POST", headers: correctionHeaders(), body: JSON.stringify({ items: cart(), paymentMethod: method,
        deliveryMethod: "pickup", pickupLocationId: locationId, ...(pickupAt !== "immediate" ? { pickupAt } : {}), tipAmount: Number(tip),
        ...(coupon.trim() ? { couponCode: coupon.trim(), applyCouponIfEligible: true } : {}) }) }, true);
      setReview({ conversion, quote });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not review the correction."); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!review || !accepted) return;
    setBusy(true); setError(null);
    try {
      const replacement = await request<{ id: number }>("/api/orders", { method: "POST", headers: correctionHeaders(), body: JSON.stringify({ items: cart(),
        paymentMethod: method, selectedPaymentMethod: method, deliveryMethod: "pickup", pickupLocationId: locationId,
        ...(pickupAt !== "immediate" ? { pickupAt } : {}), notes,
        checkoutConversionToken: review.conversion.checkoutConversionToken ?? review.conversion.conversionToken,
        checkoutConversionSnapshot: Object.fromEntries(Object.entries(review.conversion).filter(([key]) => !["conversionToken", "checkoutConversionToken"].includes(key))),
        checkoutConfirmation: { ...review.conversion.confirmation, paymentMethod: method, checkoutTaxQuoteToken: review.quote.checkoutTaxQuoteToken, customerCreditAmount: 0, tipAmount: Number(tip) },
      }) }, true);
      navigate(`/orders/${replacement.id}`);
      await onSaved();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the correction."); }
    finally { setBusy(false); }
  }

  async function checkPayment() {
    setBusy(true); setError(null); setPaymentResult(null);
    try {
      const token = await getToken();
      if (!token) {
        setError("Sign in again to check this PayPal payment.");
        return;
      }
      const response = await fetch(`/api/admin/payments/paypal/orders/${order.id}/reconciliation`, {
        headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const messages: Record<string, string> = {
          PAYMENT_NOT_FOUND: "MyOrder could not find a linked PayPal payment attempt for this order.",
          RECONCILIATION_MISMATCH: "The PayPal payment details do not match this order. Review the linked transaction before fulfilling.",
          PAYPAL_ORDER_FINALIZATION_FAILED: "PayPal confirmed payment. MyOrder could not finalize the order. Review the order with support before fulfilling. Do not charge the customer again.",
        };
        const code = typeof result?.error === "string" ? result.error : "";
        const message = Object.hasOwn(messages, code) ? messages[code] : undefined;
        setError(message ?? `MyOrder could not verify the PayPal payment (HTTP ${response.status}). Check the order and PayPal transaction before collecting payment again.`);
        return;
      }
      if (typeof result?.providerState !== "string" || typeof result?.localState !== "string") {
        setError("MyOrder returned an unreadable payment status. Refresh the order and check PayPal before collecting payment again.");
        return;
      }
      const paid = result.providerState === "COMPLETED" && result.localState === "captured";
      const status = paid
        ? "PayPal payment verified. This order is paid."
        : `PayPal: ${result.providerState}. MyOrder: ${result.localState}.`;
      setPaymentResult(status);
      try {
        await onSaved();
      } catch {
        setPaymentResult(`${status} The order screen could not refresh. Reload the page to see the latest order status.`);
      }
    } catch {
      setError("MyOrder could not reach the payment status endpoint. Check the order and PayPal transaction before collecting payment again.");
    } finally { setBusy(false); }
  }

  const input = "mt-1 w-full rounded border bg-background p-2";
  if (!context) return <p role="status" className="text-sm">{error ?? "Loading product editing…"}</p>;
  if (context.blockedReason) return <div className="space-y-2 rounded border p-2 text-sm"><p>{context.blockedReason}</p>
    {order.paymentStatus === "unpaid" && (order.selectedPaymentMethod ?? order.paymentMethod ?? "").includes("paypal") &&
      <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={() => void checkPayment()}>{busy ? "Checking PayPal…" : "Check PayPal payment status"}</button>}
    {paymentResult && <p role="status">{paymentResult}</p>}{error && <p role="alert" className="text-destructive">{error}</p>}
    {context.replacementOrderId && <Link className="underline" href={`/orders/${context.replacementOrderId}`}>Open corrected order #{context.replacementOrderId}</Link>}</div>;
  if (!revisionMatches) return <p role="alert" className="text-sm text-destructive">This order changed. Refresh the page before editing products.</p>;
  return <fieldset disabled={busy} className="space-y-3 border-t pt-3">
    <legend className="text-sm font-semibold">Products and quantities</legend>
    {context.replacesOrderId && <Link className="block text-xs underline" href={`/orders/${context.replacesOrderId}`}>Original order #{context.replacesOrderId}</Link>}
    {lines.map((line, index) => <div className="flex flex-wrap items-center gap-2" key={`${line.catalogItemId}:${index}`}>
      <span className="min-w-32 flex-1 text-sm">{line.name}</span>
      <input aria-label={`Quantity for ${line.name}`} type="number" min={1} max={10000} step={1} className="w-20 rounded border bg-background p-2"
        value={line.quantity || ""} onChange={event => setLines(current => current.map((item, i) => i === index ? { ...item, quantity: Number(event.target.value) } : item))} />
      <button type="button" className="text-sm underline" onClick={() => setLines(current => current.filter((_, i) => i !== index))}>Remove</button>
    </div>)}
    <label className="block text-sm">Find a product to add
      <input className={input} maxLength={80} value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    <ul className="max-h-48 space-y-1 overflow-auto" aria-label="Products to add">
      {products.map(product => <li key={product.optionId}><button type="button" className="w-full rounded border px-2 py-1 text-left text-sm" disabled={lines.length >= 100}
        onClick={() => setLines(current => {
          const index = current.findIndex(line => line.optionId === product.optionId || (!line.optionId && line.catalogItemId === product.id));
          return index < 0 ? [...current, { catalogItemId: product.id, optionId: product.optionId, name: product.name, quantity: 1 }]
            : current.map((line, i) => i === index ? { ...line, optionId: product.optionId, name: product.name, quantity: line.quantity + 1 } : line);
        })}>Add {product.name} · ${product.price.toFixed(2)}</button></li>)}
    </ul>
    <label className="block text-sm">Payment selection
      <select className={input} value={method} onChange={event => setMethod(event.target.value)}><option value="cash">Cash</option><option value="paypal">Digital payment through PayPal</option></select>
    </label>
    <label className="block text-sm">Pickup location
      <select className={input} value={locationId ?? ""} onChange={event => { setLocationId(Number(event.target.value)); setPickupAt(""); }}>
        <option value="">Select location</option>{locations.map(location => <option key={location.locationId} value={location.locationId}>{location.locationName}</option>)}
      </select>
    </label>
    <label className="block text-sm">Pickup time
      <select className={input} value={pickupAt} onChange={event => setPickupAt(event.target.value)}>
        <option value="">Select time</option>{selected?.immediateAvailable && <option value="immediate">As soon as available</option>}
        {selected?.slots.map(slot => <option key={slot.at} value={slot.at}>{slot.label}</option>)}
      </select>
    </label>
    <label className="block text-sm">Tip<input className={input} inputMode="decimal" value={tip} onChange={event => setTip(event.target.value)} /></label>
    <label className="block text-sm">Coupon (optional)<input className={input} maxLength={32} value={coupon} onChange={event => setCoupon(event.target.value)} /></label>
    <p className="text-xs text-muted-foreground">Saving creates a linked corrected order and cancels #{order.id} together. Prices, discounts, stock and tax are checked again. This does not collect a payment or reopen a finalized shift.</p>
    {reason.trim().length < 3 && <p className="text-sm">Enter a reason above (at least three characters) to review this correction.</p>}
    {!validLines && <p className="text-sm text-destructive">Keep at least one product and use whole quantities from 1 to 10,000. To remove every item, cancel or void the order.</p>}
    {!validPickup && <p className="text-sm">Select an available pickup location and time.</p>}
    {!validTip && <p className="text-sm text-destructive">Enter a valid tip from $0.00 to $1,000.00.</p>}
    <button type="button" className="rounded border px-3 py-2 text-sm" onClick={() => void prepare()}
      disabled={busy || !changed || !validLines || !validTip || !validPickup || reason.trim().length < 3}>Review corrected total</button>
    {review && <div className="space-y-2 rounded border p-3 text-sm" role="status">
      <p>Original total: ${order.total.toFixed(2)} · Corrected total: ${review.quote.finalAmountDue.toFixed(2)} · Tax: ${review.quote.customerTax.toFixed(2)}</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />The customer reviewed this correction, total and pickup information.</label>
      <button type="button" className="rounded bg-primary px-3 py-2 text-primary-foreground" disabled={busy || !accepted} onClick={() => void save()}>Save corrected order</button>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </fieldset>;
}
