import { Link } from "wouter";
import { speedOrderEntry, useOrderAttention } from "@/components/speed-order-navigation";
import "./speed-order.css";
import { DEFAULT_REGISTER_DESIGN, RegisterDesignEditor, RegisterTileContent, registerButtonColors, type RegisterDesign } from "@/components/speed-order-button-design";
import { StaffSupportInbox } from "@/components/zappy-support-chat";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAuth } from "@clerk/react";
import { CheckCircle2, Minus, Plus, RefreshCw, Search, ShoppingBasket, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useStorefrontClosure } from "@/components/StorefrontClosureNotice";

type Slot = { slot: number; source: "pin" | "rank" | "empty"; catalogItemId: number | null; units: number; name: string | null; price: number | null; imageUrl: string | null; design?: RegisterDesign | null };

type RegisterProduct = { id: number; name: string; price: number; imageUrl?: string | null; design?: RegisterDesign | null };

type Member = { id: number; name: string; terms?: { text: string; version: number } };
type PickupLocation = { locationId: number; locationName: string; configured: boolean; immediateAvailable: boolean; slots: Array<{ at: string; label: string }>; message: string };
type CheckoutQuote = { merchandiseSubtotal: number; customerTax: number; deliveryFee: number; tipAmount: number; finalAmountDue: number; tenderDue: number; checkoutTaxQuoteToken: string; pickup?: { locationId: number; pickupAt: string } | null };
type Conversion = { conversionToken: string; checkoutConversionToken?: string; confirmation: { acceptedAllSalesFinal: true; confirmedAt: string; legalDisclaimerText: string }; converted: { items: Array<{ catalogItemId: number; displayName: string; quantity: number; unitPrice: number; lineSubtotal: number }> } };

const FINAL_SALE_TEXT = "All sales are final. I confirm the customer reviewed the item list, quantities, server pricing, and pickup instructions before payment.";

function errorMessage(value: unknown, fallback: string) {
  if (value && typeof value === "object") {
    const body = value as { error?: unknown; message?: unknown };
    if (typeof body.message === "string") return body.message;
    if (typeof body.error === "string") return body.error.replaceAll("_", " ");
  }
  return fallback;
}

export default function SpeedOrder() {
  const { getToken, sessionId } = useAuth();
  const { unreadIds } = useOrderAttention();
  const unreadCount = unreadIds.length;
  const [chatOpen, setChatOpen] = useState(true);
  const { data: activeClosure } = useStorefrontClosure();
  const [canPin, setCanPin] = useState(false);
  const [editSlot, setEditSlot] = useState<number | null>(null);
  const [draftDesign, setDraftDesign] = useState<RegisterDesign>(DEFAULT_REGISTER_DESIGN);
  const [term, setTerm] = useState("");
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState("");
  const [fullscreen, setFullscreen] = useState(() => Boolean(document.fullscreenElement));
  const [fullscreenError, setFullscreenError] = useState(false);

  useEffect(() => {
    const update = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);

  async function toggleFullscreen() {
    setFullscreenError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      setFullscreenError(true);
    }
  }

  const [category, setCategory] = useState<string | null>(null);
  const [saleProducts, setSaleProducts] = useState<Record<number, RegisterProduct>>({});
  const [slots, setSlots] = useState<Slot[]>([]);
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [memberQuery, setMemberQuery] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [selectedMember, setSelectedMember] = useState<Member | null>(null);
  const [membersLoading, setMembersLoading] = useState(false);
  const [pickupLocations, setPickupLocations] = useState<PickupLocation[]>([]);
  const [pickupLocationId, setPickupLocationId] = useState<number | null>(null);
  const [pickupAt, setPickupAt] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [quote, setQuote] = useState<CheckoutQuote | null>(null);
  const [conversion, setConversion] = useState<Conversion | null>(null);
  const [cashOrder, setCashOrder] = useState<{ id: number; due: number; key: string } | null>(null);
  const [drawerRequested, setDrawerRequested] = useState(false);
  const [drawerMessage, setDrawerMessage] = useState("");
  const [amountTendered, setAmountTendered] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "paypal">("cash");
  const [digitalOrder, setDigitalOrder] = useState<{ id: number; url: string } | null>(null);
  const [paymentQr, setPaymentQr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"guest" | "review" | "order" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [success, setSuccess] = useState<{ orderId: number; total: number; change: number } | null>(null);

  const authHeaders = useCallback(async (memberId?: number) => {
    const token = await getToken();
    return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(memberId ? { "X-Speed-Order-Member-Id": String(memberId) } : {}) };
  }, [getToken]);

  const request = useCallback(async <T,>(url: string, init: RequestInit = {}, memberId?: number): Promise<T> => {
    const response = await fetch(url, { ...init, headers: { ...(await authHeaders(memberId)), ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(errorMessage(data, `Request failed (${response.status})`));
    return data as T;
  }, [authHeaders]);

  const [noSaleOpen, setNoSaleOpen] = useState(false);
  const [noSaleBusy, setNoSaleBusy] = useState(false);
  const [noSaleNotice, setNoSaleNotice] = useState("");
  async function openDrawerWithoutSale() {
    if (noSaleBusy || busy || itemCount > 0) return;
    setNoSaleBusy(true);
    setNoSaleNotice("");
    try {
      await request<{ sent: true }>("/api/speed-order/no-sale", {
        method: "POST",
        body: JSON.stringify({ requestId: crypto.randomUUID() }),
      });
      setNoSaleNotice("Drawer command sent. Check the drawer.");
    } catch (error) {
      setNoSaleNotice(error instanceof Error ? error.message : "Drawer result unknown. Check the drawer.");
    } finally {
      setNoSaleBusy(false);
      setNoSaleOpen(false);
    }
  }

  const digitalPayment = useQuery({
    queryKey: ["speed-order", sessionId, "payment", digitalOrder?.id],
    enabled: digitalOrder !== null && !!sessionId,
    queryFn: ({ signal }) => request<{ status: "awaiting_payment" | "verification_pending" | "paid" | "cancelled" | "expired"; orderId?: number }>(`/api/speed-order/payment-attempts/${digitalOrder!.id}`, { signal, cache: "no-store" }),
    refetchInterval: query => ["paid", "cancelled", "expired"].includes(query.state.data?.status ?? "") ? false : 4_000,
  });
  useEffect(() => {
    if (!digitalOrder) return;
    let current = true;
    void import("qrcode").then(qrcode => qrcode.toDataURL(digitalOrder.url, { width: 240, margin: 3 }))
      .then(url => { if (current) setPaymentQr(url); }).catch(() => {});
    return () => { current = false; };
  }, [digitalOrder]);

  const lookup = term.trim().replace(/[\\%_]/g, "").trim();
  const matches = useQuery({
    queryKey: ["speed-order", sessionId, "pin-search", lookup],
    enabled: !!sessionId && canPin && editSlot !== null && lookup.length >= 2,
    queryFn: ({ signal }) => request<{ items: { id: number; name: string; price: number }[] }>(
      `/api/speed-order/catalog?q=${encodeURIComponent(lookup)}`, { signal }),
  });

  const categories = useQuery({
    queryKey: ["speed-order", sessionId, "categories"],
    enabled: !!sessionId,
    queryFn: ({ signal }) => request<{ categories: string[] }>("/api/speed-order/categories", { signal }),
  });
  const categoryItems = useInfiniteQuery({
    queryKey: ["speed-order", sessionId, "category-items", category],
    enabled: !!sessionId && category !== null,
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => request<{ items: RegisterProduct[]; nextCursor: number | null }>(
      `/api/speed-order/category-items?category=${encodeURIComponent(category ?? "")}&after=${pageParam}`, { signal }),
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const products = category === null
    ? slots.flatMap(({ catalogItemId, name, price, imageUrl, design }) =>
      catalogItemId !== null && name !== null && price !== null ? [{ id: catalogItemId, name, price, imageUrl, design }] : [])
    : categoryItems.data?.pages.flatMap(page => page.items) ?? [];

  const loadTopTwelve = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const data = await request<{ slots: Slot[]; canPin: boolean }>("/api/speed-order/top-twelve");
      setCanPin(data.canPin === true);
      setSlots(Array.isArray(data.slots) ? data.slots : []);
    } catch (error) { setLoadError(error instanceof Error ? error.message : "Could not load Speed Order."); }
    finally { setLoading(false); }
  }, [request]);

  useEffect(() => { void loadTopTwelve(); }, [loadTopTwelve]);
  useEffect(() => {
    const timer = window.setTimeout(async () => {
      setMembersLoading(true);
      try { setMembers((await request<{ members: Member[] }>(`/api/speed-order/members?q=${encodeURIComponent(memberQuery)}`)).members); }
      catch { setMembers([]); }
      finally { setMembersLoading(false); }
    }, 200);
    return () => window.clearTimeout(timer);
  }, [memberQuery, request]);

  const lines = useMemo(() => Object.entries(quantities).flatMap(([id, quantity]) => quantity > 0 ? [{ catalogItemId: Number(id), quantity }] : []), [quantities]);
  const itemCount = lines.reduce((sum, line) => sum + line.quantity, 0);
  const invalidateReview = () => { setConversion(null); setQuote(null); setAmountTendered(""); setActionError(null); };
  const changeQuantity = (id: number, delta: number) => {
    invalidateReview(); setSuccess(null);
    setQuantities(current => ({ ...current, [id]: Math.max(0, Math.min(99, (current[id] ?? 0) + delta)) }));
  };

  async function selectGuest() {
    setBusy("guest");
    setActionError(null);
    try {
      const guest = await request<Member>("/api/speed-order/guest", { method: "POST" });
      setAccepted(false);
      setPaymentMethod("cash");
      invalidateReview();
      setSelectedMember(guest);
      setMemberQuery("");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Guest could not be selected.");
    } finally {
      setBusy(null);
    }
  }

  const memberId = selectedMember?.id;
  useEffect(() => {
    const controller = new AbortController();
    setConversion(null); setQuote(null); setAmountTendered(""); setActionError(null);
    setPickupLocations([]); setPickupLocationId(null); setPickupAt("");
    if (memberId && !activeClosure) {
      void request<{ locations: PickupLocation[] }>("/api/orders/pickup-availability", {
        signal: controller.signal, cache: "no-store",
      }, memberId).then(({ locations }) => {
        if (controller.signal.aborted) return;
        const available = locations.filter(location => location.configured);
        const first = available.find(location => location.immediateAvailable || location.slots.length > 0);
        setPickupLocations(available);
        setPickupLocationId(first?.locationId ?? null);
        setPickupAt(first?.immediateAvailable ? "immediate" : "");
        if (!first) setActionError("Pickup is currently unavailable.");
      }).catch(error => {
        if (!controller.signal.aborted) setActionError(error instanceof Error ? error.message : "Pickup availability could not be loaded.");
      });
    }
    return () => controller.abort();
  }, [memberId, request, activeClosure]);

  const selectedPickup = pickupLocations.find(location => location.locationId === pickupLocationId);
  const pickupSelected = !activeClosure && !!selectedPickup && (pickupAt === "immediate"
    ? selectedPickup.immediateAvailable
    : selectedPickup.slots.some(slot => slot.at === pickupAt));

  async function reviewOrder() {
    if (!selectedMember || !lines.length || !accepted || !selectedPickup || !pickupSelected) return;
    setBusy("review"); setActionError(null);
    try {
      const confirmation = { acceptedAllSalesFinal: true as const, confirmedAt: new Date().toISOString(), legalDisclaimerText: FINAL_SALE_TEXT };
      const converted = await request<Conversion>("/api/cart/convert", { method: "POST", body: JSON.stringify({ items: lines, confirmation }) }, selectedMember.id);
      const selection = pickupAt === "immediate" ? undefined : pickupAt;
      const priced = await request<CheckoutQuote>("/api/checkout/quote", {
        method: "POST", body: JSON.stringify({ items: lines, paymentMethod, deliveryMethod: "pickup",
          pickupLocationId: selectedPickup.locationId, ...(selection ? { pickupAt: selection } : {}) }),
      }, selectedMember.id);
      setConversion(converted); setQuote(priced); setAmountTendered("");
    } catch (error) { setActionError(error instanceof Error ? error.message : "Could not prepare this order."); }
    finally { setBusy(null); }
  }

  async function placeOrder() {
    if (activeClosure || !selectedMember || !conversion || !quote || !pickupLocationId || digitalOrder) return;
    setBusy("order"); setActionError(null);
    try {
      const pickup = pickupAt && pickupAt !== "immediate" ? pickupAt : undefined;
      if (paymentMethod === "paypal") {
        const prepared = await request<{ attemptId: number }>("/api/checkout/digital/prepare", {
          method: "POST",
          headers: { "Idempotency-Key": `speed-qr-${quote.checkoutTaxQuoteToken}` },
          body: JSON.stringify({ items: lines, paymentMethod: "paypal", checkoutTaxQuoteToken: quote.checkoutTaxQuoteToken,
            checkoutConversionToken: conversion.checkoutConversionToken ?? conversion.conversionToken,
            checkoutConversionSnapshot: Object.fromEntries(Object.entries(conversion).filter(([key]) => !["conversionToken", "checkoutConversionToken"].includes(key))),
            checkoutConfirmation: conversion.confirmation }),
        }, selectedMember.id);
        const url = new URL(`${import.meta.env.BASE_URL}pay-attempt/${prepared.attemptId}`, window.location.origin).href;
        setPaymentQr(null); setDigitalOrder({ id: prepared.attemptId, url });
        setQuantities({}); setAccepted(false); invalidateReview();
        return;
      }
      const order = await request<{ id: number }>("/api/orders", { method: "POST",
        headers: selectedMember.terms ? { "X-Speed-Order-Guest-Terms-Version": String(selectedMember.terms.version) } : undefined,
        body: JSON.stringify({
        items: lines, selectedPaymentMethod: paymentMethod, paymentMethod, pickupLocationId, ...(pickup ? { pickupAt: pickup } : {}),
        checkoutConversionToken: conversion.checkoutConversionToken ?? conversion.conversionToken,
        checkoutConversionSnapshot: Object.fromEntries(Object.entries(conversion).filter(([key]) => !["conversionToken", "checkoutConversionToken"].includes(key))),
        checkoutConfirmation: { ...conversion.confirmation, paymentMethod, checkoutTaxQuoteToken: quote.checkoutTaxQuoteToken, customerCreditAmount: 0, tipAmount: 0 },
      }) }, selectedMember.id);
      setCashOrder({ id: order.id, due: quote.tenderDue, key: `speed-order-${order.id}-cash` });
      setDrawerRequested(false);
      setDrawerMessage("");
      setQuantities({}); setConversion(null); setQuote(null); setAccepted(false); setAmountTendered("");
    } catch (error) { setActionError(error instanceof Error ? error.message : "Order could not be completed."); }
    finally { setBusy(null); }
  }

  async function cashAction(drawer: boolean) {
    if (!cashOrder || busy || (drawer && drawerRequested)) return;
    const tendered = Number(amountTendered);
    if (!drawer && (!/^\d{1,7}(\.\d{1,2})?$/.test(amountTendered) || tendered < cashOrder.due)) {
      setActionError("Cash received must cover the server total."); return;
    }
    setBusy("order"); setActionError(null);
    try {
      const url = `/api/orders/${cashOrder.id}/closeout`;
      if (drawer) {
        setDrawerRequested(true);
        const result = await request<{ sent: boolean }>(url, { method: "POST", body: JSON.stringify({ action: "open_cash_drawer" }) });
        setDrawerMessage(result.sent ? "Drawer command sent. Collect cash before closing." : "Check drawer with supervisor.");
        return;
      }
      const closed = await request<{ cash: { changeGiven: string | number } }>(url, { method: "POST", body: JSON.stringify({
        paymentMethod: "cash", amountTendered: tendered.toFixed(2), idempotencyKey: cashOrder.key, supervisorOverride: false,
      }) });
      setSuccess({ orderId: cashOrder.id, total: cashOrder.due, change: Number(closed.cash.changeGiven) });
      setCashOrder(null); setAmountTendered("");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Verify this check at the register.");
    } finally { setBusy(null); }
  }

  if (cashOrder) return <section className="mx-auto max-w-lg space-y-4 rounded-xl border p-5">
    <h1 className="text-xl font-semibold">Cash order #{cashOrder.id} · ${cashOrder.due.toFixed(2)} due</h1>
    <p>Order placed. Payment outstanding.</p>
    <Button variant="outline" disabled={!!busy || drawerRequested} onClick={() => void cashAction(true)}>Open cash drawer</Button>
    {drawerMessage && <p role="status">{drawerMessage}</p>}
    <label className="block">Cash received<Input inputMode="decimal" value={amountTendered} onChange={e => setAmountTendered(e.target.value)} /></label>
    {actionError && <p role="alert">{actionError}</p>}
    <Button disabled={!!busy || !amountTendered} onClick={() => void cashAction(false)}>Confirm cash received &amp; close</Button>
    <Button variant="outline" disabled={!!busy} onClick={() => { setCashOrder(null); setActionError(null); }}>Leave check open</Button>
  </section>;

  if (digitalOrder) {
    const paid = digitalPayment.data?.status === "paid";
    const closed = ["cancelled", "expired"].includes(digitalPayment.data?.status ?? "");
    return <section className="mx-auto max-w-xl space-y-4 rounded-xl border bg-card p-6" aria-label="Customer payment">
      <h1 className="text-xl font-semibold">{paid && digitalPayment.data?.orderId ? `Order #${digitalPayment.data.orderId}` : "Customer payment handoff"}</h1>
      <p role="status">{paid ? "Payment confirmed" : closed ? "Payment link cancelled or expired; no order was placed" : digitalPayment.data?.status === "verification_pending" ? "Payment verification pending – do not hand over items" : "Awaiting customer payment"}</p>
      {!paid && !closed && <>
        <p>Ask the customer to scan the code and sign in to the account selected for this checkout. They must review and approve the amount. Their checkout shows the payment methods available on their device.</p>
        {paymentQr && <img src={paymentQr} alt="Scan to review and pay" width={240} height={240} />}
        <a className="text-primary underline" href={digitalOrder.url} target="_blank" rel="noreferrer">Open customer payment link</a>
        {digitalPayment.isError && <p role="alert">Could not verify payment here. Do not hand over items until payment is confirmed.</p>}
      </>}
      {(!paid && digitalPayment.data?.status !== "cancelled") && <Button type="button" variant="outline" disabled={busy !== null} onClick={async () => {
        setBusy("order"); setActionError(null);
        try { await request(`/api/speed-order/payment-attempts/${digitalOrder.id}/abandon`, { method: "POST", body: "{}" }); await digitalPayment.refetch(); }
        catch (err) { setActionError(err instanceof Error ? err.message : "Payment handoff could not be cancelled."); }
        finally { setBusy(null); }
      }}>Cancel unpaid link</Button>}
      {actionError && <p role="alert">{actionError}</p>}
      <Button type="button" variant="outline" disabled={busy !== null} onClick={() => { setDigitalOrder(null); setPaymentQr(null); setActionError(null); }}>
        Start another order
      </Button>
    </section>;
  }

  function edit(slot: number | null) {
    setEditSlot(slot); setTerm(""); setEditError("");
    setDraftDesign(slots.find(s => s.slot === slot)?.design ?? DEFAULT_REGISTER_DESIGN);
  }
  async function saveSlot(id: number | null) {
    if (!canPin || editSlot === null || saving || itemCount || busy) return;
    const pins = slots.flatMap(s => s.source === "pin" && s.slot !== editSlot && s.catalogItemId !== null
      ? [{ slot: s.slot, catalogItemId: s.catalogItemId }] : []);
    if (id !== null) pins.push({ slot: editSlot, catalogItemId: id });
    setSaving(true); setEditError("");
    try {
      await request("/api/speed-order/pins", { method: "PUT", body: JSON.stringify({ pins }) });
      edit(null);
      await loadTopTwelve();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "Could not save Top Sellers.");
    } finally { setSaving(false); }
  }

  async function saveDesign() {
    if (!canPin || editSlot === null || saving || itemCount || busy) return;
    setSaving(true); setEditError("");
    try {
      await request(`/api/speed-order/design/${editSlot}`, { method: "PUT", body: JSON.stringify(draftDesign) });
      edit(null);
      await loadTopTwelve();
    } catch (error) {
      setEditError(error instanceof Error ? error.message : "Could not save button design.");
    } finally { setSaving(false); }
  }
  const editingProduct = slots.find(s => s.slot === editSlot);

  if (success) return <section className="mx-auto max-w-lg py-8" data-testid="speed-order-success"><div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-6 text-center"><CheckCircle2 className="mx-auto h-12 w-12 text-emerald-400" /><h1 className="mt-3 text-2xl font-bold">Order complete</h1><p className="mt-2">Order #{success.orderId} · ${success.total.toFixed(2)}</p><p className="text-sm text-muted-foreground">Change due: ${success.change.toFixed(2)}</p><Button className="mt-5 w-full min-h-12" onClick={() => setSuccess(null)}>Start another Speed Order</Button></div></section>;

  return <section className="speed-order flex min-h-dvh flex-col gap-2 p-2 lg:h-dvh lg:min-h-0" data-testid="speed-order-screen">
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-2 pb-2">
      <h1 className="text-xl font-bold">Speed Order</h1>
      <nav aria-label="Register navigation" className="flex flex-wrap gap-2">
        <Button asChild variant="outline" data-speed-tone="shift"><Link href="/staff" state={speedOrderEntry}>Shift Info</Link></Button>
        <Button asChild variant="outline" data-speed-tone="orders" className={unreadCount ? "speed-order-orders-alert" : undefined}>
          <Link href="/staff/orders" state={speedOrderEntry}>
            Orders {unreadCount > 0 && <span className="rounded-full bg-cyan-200 px-2 text-xs font-bold text-slate-900">{unreadCount} new</span>}
          </Link>
        </Button>
        <span role="status" className="sr-only">{unreadCount > 0 ? `${unreadCount} unviewed ${unreadCount === 1 ? "order" : "orders"}` : ""}</span>
        <Button type="button" variant="outline" data-speed-tone="chat" aria-expanded={chatOpen} aria-controls="speed-order-chat" onClick={() => setChatOpen(open => !open)}>Zappy Chat</Button>
        <Dialog open={noSaleOpen} onOpenChange={open => { if (!noSaleBusy) setNoSaleOpen(open); }}>
          <DialogTrigger asChild><Button type="button" variant="outline" data-speed-tone="drawer" disabled={!!busy || noSaleBusy || itemCount > 0}>No Sale</Button></DialogTrigger>
          <DialogContent>
            <DialogHeader><DialogTitle>Open cash drawer?</DialogTitle>
              <DialogDescription>This opens the drawer for your register and records the action without creating a sale.</DialogDescription>
            </DialogHeader>
            <Button type="button" disabled={noSaleBusy || !!busy || itemCount > 0} onClick={() => void openDrawerWithoutSale()}>
              {noSaleBusy ? "Sending…" : "Open drawer"}
            </Button>
          </DialogContent>
        </Dialog>
        <Button asChild variant="outline" data-speed-tone="settings"><Link href="/csr-settings" state={speedOrderEntry}>CSR Settings</Link></Button>
        {document.fullscreenEnabled && (
          <Button type="button" variant="outline" onClick={() => void toggleFullscreen()}>
            {fullscreen ? "Exit full screen" : "Full screen"}
          </Button>
        )}
      </nav>
    </header>
    {noSaleNotice && <p role="status" className="px-2 text-sm">{noSaleNotice}</p>}
    {fullscreenError && <p role="status">Full screen is unavailable in this browser window.</p>}
    <div className="grid gap-2 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(19rem,1fr)_minmax(0,2fr)]">
      <div className="flex min-w-0 flex-col rounded-xl border bg-card lg:min-h-0">
        <div className="space-y-2 p-3 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
    <div className="border-b pb-3"><div className="flex items-center gap-2"><UserRound className="h-5 w-5 text-primary" /><label className="text-base font-bold" htmlFor="member-search">Customer</label></div><div className="mt-3 flex items-center gap-2"><div className="relative min-w-0 flex-1"><Search className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" /><Input id="member-search" disabled={busy !== null} className="h-12 pl-10 text-base" value={memberQuery} onChange={event => { setMemberQuery(event.target.value); setSelectedMember(null); invalidateReview(); }} placeholder="Search name or email" /></div>
      <Button type="button" variant="outline" data-speed-tone="guest" className="h-12 shrink-0 font-bold" disabled={busy !== null}
        onClick={() => void selectGuest()}>Guest</Button></div>
      {selectedMember ? <div className="mt-2 rounded-lg bg-primary/10 p-3 font-medium">{selectedMember.name}</div> : <div className="mt-2 max-h-44 overflow-y-auto rounded-lg border">{membersLoading ? <p className="p-3 text-sm text-muted-foreground">Loading members…</p> : members.length ? members.map(member => <button type="button" key={member.id} disabled={busy !== null} onClick={() => { setSelectedMember(member); setMemberQuery(member.name); invalidateReview(); }} className="block min-h-11 w-full border-b px-3 py-2 text-left text-sm last:border-0 hover:bg-muted">{member.name}</button>) : <p className="p-3 text-sm text-muted-foreground">No eligible members found.</p>}</div>}</div>
    {activeClosure && <p role="status" className="text-base font-semibold text-destructive">Pickup scheduling is paused while the store is closed.</p>}
    {!activeClosure && selectedMember && pickupLocations.length > 0 && (
      <fieldset disabled={busy !== null} className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
        <label className="text-xs font-medium">Pickup location
          <select className="mt-1 block w-full rounded-md border bg-background p-2" value={pickupLocationId ?? ""}
            onChange={event => {
              const selected = pickupLocations.find(location => location.locationId === Number(event.target.value));
              invalidateReview();
              setPickupLocationId(selected?.locationId ?? null);
              setPickupAt(selected?.immediateAvailable ? "immediate" : "");
            }}>
            <option value="">Choose a pickup location</option>
            {pickupLocations.map(location => <option key={location.locationId} value={location.locationId}>{location.locationName}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium">Pickup time
          <select className="mt-1 block w-full rounded-md border bg-background p-2" value={pickupAt}
            onChange={event => { invalidateReview(); setPickupAt(event.target.value); }}>
            <option value="">Choose a pickup time</option>
            {selectedPickup?.immediateAvailable && <option value="immediate">Immediate pickup</option>}
            {selectedPickup?.slots.map(slot => <option key={slot.at} value={slot.at}>{slot.label}</option>)}
          </select>
        </label>
      </fieldset>
    )}
    <section aria-label="Current order" className="border-t pt-3">
      <h2 className="font-bold">Current order</h2>
      {lines.length === 0 && <p className="mt-2 text-sm text-muted-foreground">Tap a product to add it.</p>}
      <ul className="divide-y">
        {lines.map(({ catalogItemId: id, quantity }) => {
          const product = saleProducts[id];
          if (!product) return null;
          return (
            <li key={id} className="space-y-2 py-2">
              <div className="flex justify-between gap-2">
                <span>{product.name}</span>
                <span className="tabular-nums">${(product.price * quantity).toFixed(2)}</span>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="icon" disabled={!!busy} aria-label={`Remove one ${product.name}`} onClick={() => changeQuantity(id, -1)}><Minus /></Button>
                <span className="tabular-nums">{quantity}</span>
                <Button type="button" variant="outline" size="icon" disabled={!!busy || quantity >= 99} aria-label={`Add one ${product.name}`} onClick={() => changeQuantity(id, 1)}><Plus /></Button>
              </div>
            </li>
          );
        })}
      </ul>
      {!quote && lines.length > 0 && <p className="mt-2 text-sm">
        Estimated subtotal: ${lines.reduce((sum, line) => sum + (saleProducts[line.catalogItemId]?.price ?? 0) * line.quantity, 0).toFixed(2)}
      </p>}
    </section>
        </div>
        <div className="space-y-2 border-t p-3 lg:max-h-[48%] lg:shrink-0 lg:overflow-y-auto">
    <fieldset className="rounded-xl border bg-card p-3" disabled={busy !== null}>
      <legend className="px-1 text-sm font-semibold">Payment</legend>
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" data-speed-tone="cash"
          aria-pressed={paymentMethod === "cash"} onClick={() => { setPaymentMethod("cash"); invalidateReview(); }}>Cash</Button>
        <Button type="button" variant="outline" data-speed-tone="digital"
          aria-pressed={paymentMethod === "paypal"} disabled={!selectedMember || !!selectedMember.terms}
          onClick={() => { setPaymentMethod("paypal"); invalidateReview(); }}>Digital</Button>
      </div>
      {paymentMethod === "paypal" && <p className="mt-2 text-sm text-muted-foreground">
        Available card and wallet options appear on the customer's payment page.
      </p>}
      {selectedMember?.terms && <p className="mt-2 text-sm text-muted-foreground">
        Guest orders accept cash. Select a member for digital payment.
      </p>}
    </fieldset>
    <div className="rounded-xl border bg-card p-4"><div className="flex items-center justify-between"><div className="flex items-center gap-2"><ShoppingBasket className="h-5 w-5" /><span className="font-semibold">{itemCount} item{itemCount === 1 ? "" : "s"}</span></div>{quote && <span className="text-xl font-bold">${quote.tenderDue.toFixed(2)}</span>}</div>{quote && <div className="mt-3 space-y-1 rounded-lg bg-muted p-3 text-sm"><div className="flex justify-between"><span>Merchandise</span><span>${quote.merchandiseSubtotal.toFixed(2)}</span></div><div className="flex justify-between"><span>Tax</span><span>${quote.customerTax.toFixed(2)}</span></div><div className="flex justify-between font-bold"><span>Server total</span><span>${quote.finalAmountDue.toFixed(2)}</span></div></div>}<label className="mt-3 flex items-start gap-2 text-xs"><input type="checkbox" className="mt-1 h-4 w-4" checked={accepted} onChange={event => { setAccepted(event.target.checked); invalidateReview(); }} /><span>{selectedMember?.terms && <span className="mb-2 block whitespace-pre-wrap">{selectedMember.terms.text}</span>}{paymentMethod === "paypal" ? "I reviewed the item list and pickup selection. The customer must confirm the final sale and authorize payment on their device." : FINAL_SALE_TEXT}{selectedMember?.terms && " I confirm the guest accepted the customer terms."}</span></label>{actionError && <div role="alert" className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">{actionError}</div>}{quote && pickupLocations.length > 0 && <div className="mt-3 text-xs text-muted-foreground">Pickup: {pickupLocations.find(location => location.locationId === pickupLocationId)?.locationName} · {pickupAt === "immediate" ? "as soon as available" : pickupLocations.flatMap(location => location.slots).find(slot => slot.at === pickupAt)?.label}</div>}<Button className="mt-3 min-h-12 w-full text-base" disabled={!selectedMember || !lines.length || !accepted || !pickupSelected || busy !== null} onClick={() => void (quote ? placeOrder() : reviewOrder())}>{busy ? "Working…" : quote ? (paymentMethod === "cash" ? "Place cash order" : "Create payment QR") : "Review server total"}</Button></div>
        </div>
      </div>
    <div className="grid min-w-0 gap-2 lg:min-h-0 lg:grid-rows-[minmax(0,1fr)_auto]">
    <section aria-label="Products" className="min-w-0 rounded-xl border bg-card p-3 lg:overflow-y-auto">
      <div aria-label="Product categories" className="mb-3 flex gap-2 overflow-x-auto pb-2">
        <Button type="button" className="min-h-11 shrink-0" variant="outline" data-speed-tone="category" aria-pressed={category === null}
          onClick={() => { edit(null); setCategory(null); }}>Top Sellers</Button>
        {categories.data?.categories.map(name => (
          <Button key={name} type="button" className="min-h-11 shrink-0" variant="outline" data-speed-tone="category" aria-pressed={category === name}
            onClick={() => { edit(null); setCategory(name); }}>{name}</Button>
        ))}
      </div>
      {categories.isError && <p role="alert">Categories could not be loaded.</p>}
      <div className="mb-3 flex items-center justify-between">
        <div><h2 className="text-lg font-bold">{category ?? "Top Sellers"}</h2></div>
        <div className="flex gap-1">
          {category === null && canPin && <Button variant="outline" disabled={!!busy || saving || loading || !!itemCount || !!loadError}
            onClick={() => edit(editSlot === null ? 0 : null)}>{editSlot === null ? "Edit Top Sellers" : "Done"}</Button>}
          {category === null && <Button size="icon" variant="ghost" aria-label="Refresh Top Sellers" disabled={loading || saving || !!itemCount || editSlot !== null}
            onClick={() => void loadTopTwelve()}><RefreshCw className={loading ? "animate-spin" : ""} /></Button>}
        </div>
      </div>
      {(category === null ? loading : categoryItems.isPending) ? <p role="status">Loading products…</p>
        : (category === null ? loadError : categoryItems.isError) ? <p role="alert">Products could not be loaded.</p>
        : canPin && editSlot !== null ? (
        <fieldset disabled={saving} className="space-y-3">
          <label className="block text-sm font-medium">Register position
            <select className="mt-1 block min-h-11 w-full rounded-lg border bg-background px-3" value={editSlot}
              onChange={e => edit(Number(e.target.value))}>
              {slots.map(s => <option key={s.slot} value={s.slot}>{s.slot + 1}. {s.name ?? "Empty"} · {s.source === "pin" ? "Pinned" : "Automatic"}</option>)}
            </select>
          </label>
          <label className="block text-sm font-medium">Find a replacement by name or SKU
            <Input value={term} maxLength={80} placeholder="Type at least two characters" onChange={e => setTerm(e.target.value)} />
          </label>
          {lookup.length >= 2 && (matches.isError ? <p role="alert">Search unavailable. Try again.</p>
            : matches.isFetching ? <p role="status">Searching…</p>
            : matches.data?.items.length ? matches.data.items.slice(0, 5).map(item =>
              <button key={item.id} type="button" className="block min-h-11 w-full rounded-lg border px-3 text-left disabled:opacity-50"
                disabled={slots.some(s => s.source === "pin" && s.catalogItemId === item.id)}
                onClick={() => void saveSlot(item.id)}>Pin {item.name} · ${item.price.toFixed(2)}</button>)
            : <p>No matching items.</p>)}
          {slots.some(s => s.slot === editSlot && s.source === "pin") &&
            <Button variant="outline" onClick={() => void saveSlot(null)}>Use automatic ranking</Button>}
          <RegisterDesignEditor key={editSlot} design={draftDesign} onChange={setDraftDesign}
            name={editingProduct?.name ?? "Product name"} price={editingProduct?.price ?? null}
            imageUrl={editingProduct?.imageUrl ?? null} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={saving || !!busy || !!itemCount} onClick={() => void saveDesign()}>Save button design</Button>
            <Button type="button" variant="outline" onClick={() => setDraftDesign(DEFAULT_REGISTER_DESIGN)}>Reset design</Button>
          </div>
          {editError && <p role="alert">{editError}</p>}
        </fieldset>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {products.map(product => (
              <button key={product.id} type="button" disabled={!!busy || quantities[product.id] >= 99}
                onClick={() => {
                  setSaleProducts(current => ({ ...current, [product.id]: product }));
                  changeQuantity(product.id, 1);
                }}
                style={registerButtonColors(product.design?.color)}
                className="flex min-h-24 touch-manipulation flex-col justify-between gap-2 rounded-xl border border-teal-600/55 bg-teal-950 p-3 text-left font-semibold text-teal-100 hover:bg-teal-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
                <RegisterTileContent name={product.name} price={product.price} imageUrl={product.imageUrl} design={product.design} />
              </button>
            ))}
          </div>
          {!products.length && <p>No products available.</p>}
          {category !== null && categoryItems.hasNextPage && (
            <Button type="button" variant="outline" className="mt-3" disabled={categoryItems.isFetchingNextPage}
              onClick={() => void categoryItems.fetchNextPage()}>Load more products</Button>
          )}
        </>
      )}
    </section>
    <div id="speed-order-chat" hidden={!chatOpen} className="min-w-0 lg:max-h-[42dvh] lg:overflow-y-auto">
      <StaffSupportInbox active={chatOpen} />
    </div>
    </div>
    </div>
  </section>;
}
