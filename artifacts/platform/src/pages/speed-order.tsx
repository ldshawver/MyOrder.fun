import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAuth } from "@clerk/react";
import { CheckCircle2, ClipboardList, LayoutGrid, Minus, Package, Plus, RefreshCw, Search, ShoppingBasket, UserRound, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useStorefrontClosure } from "@/components/StorefrontClosureNotice";

type Slot = { slot: number; source: "pin" | "rank" | "empty"; catalogItemId: number | null; units: number; name: string | null; price: number | null; imageUrl: string | null };
type CategoryPage = { items: Array<{ id: number; name: string; price: number; imageUrl: string | null }>; nextCursor: number | null };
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
  const { data: activeClosure } = useStorefrontClosure();
  const [category, setCategory] = useState<string | null>(null);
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

  const digitalPayment = useQuery({
    queryKey: ["speed-order", sessionId, "payment", digitalOrder?.id],
    enabled: digitalOrder !== null && !!sessionId,
    queryFn: ({ signal }) => request<{ paymentStatus: string; status: string }>(`/api/orders/${digitalOrder!.id}`, { signal, cache: "no-store" }),
    refetchInterval: query => ["paid", "refunded", "failed"].includes(query.state.data?.paymentStatus ?? "")
      || ["cancelled", "voided", "archived"].includes(query.state.data?.status ?? "") ? false : 4_000,
  });
  useEffect(() => {
    if (!digitalOrder) return;
    let current = true;
    void import("qrcode").then(qrcode => qrcode.toDataURL(digitalOrder.url, { width: 240, margin: 3 }))
      .then(url => { if (current) setPaymentQr(url); }).catch(() => {});
    return () => { current = false; };
  }, [digitalOrder]);

  const categories = useQuery({
    queryKey: ["speed-order", sessionId, "categories"],
    enabled: !!sessionId,
    queryFn: ({ signal }) => request<{ categories: string[] }>("/api/speed-order/categories", { signal }),
  });
  const categoryItems = useInfiniteQuery({
    queryKey: ["speed-order", sessionId, "category-items", category],
    enabled: !!sessionId && category !== null,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ category: category ?? "", after: String(pageParam) });
      return request<CategoryPage>(`/api/speed-order/category-items?${params}`, { signal });
    },
    getNextPageParam: page => page.nextCursor ?? undefined,
  });

  const loadTopNine = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const data = await request<{ slots: Slot[] }>("/api/speed-order/top-nine");
      setSlots(Array.isArray(data.slots) ? data.slots : []);
    } catch (error) { setLoadError(error instanceof Error ? error.message : "Could not load Speed Order."); }
    finally { setLoading(false); }
  }, [request]);

  useEffect(() => { void loadTopNine(); }, [loadTopNine]);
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
      const order = await request<{ id: number }>("/api/orders", { method: "POST",
        headers: selectedMember.terms ? { "X-Speed-Order-Guest-Terms-Version": String(selectedMember.terms.version) } : undefined,
        body: JSON.stringify({
        items: lines, selectedPaymentMethod: paymentMethod, paymentMethod, pickupLocationId, ...(pickup ? { pickupAt: pickup } : {}),
        checkoutConversionToken: conversion.checkoutConversionToken ?? conversion.conversionToken,
        checkoutConversionSnapshot: Object.fromEntries(Object.entries(conversion).filter(([key]) => !["conversionToken", "checkoutConversionToken"].includes(key))),
        checkoutConfirmation: { ...conversion.confirmation, paymentMethod, checkoutTaxQuoteToken: quote.checkoutTaxQuoteToken, customerCreditAmount: 0, tipAmount: 0 },
      }) }, selectedMember.id);
      if (paymentMethod === "paypal") {
        const url = new URL(`${import.meta.env.BASE_URL}pay/${order.id}`, window.location.origin).href;
        setPaymentQr(null);
        setDigitalOrder({ id: order.id, url });
        setQuantities({});
        setAccepted(false);
        invalidateReview();
        return;
      }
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
    const paid = digitalPayment.data?.paymentStatus === "paid";
    const closed = ["cancelled", "voided", "archived"].includes(digitalPayment.data?.status ?? "")
      || digitalPayment.data?.paymentStatus === "refunded";
    return <section className="mx-auto max-w-xl space-y-4 rounded-xl border bg-card p-6" aria-label="Customer payment">
      <h1 className="text-xl font-semibold">Order #{digitalOrder.id}</h1>
      <p role="status">{paid ? "Payment confirmed" : closed ? "Order closed" : "Awaiting customer payment"}</p>
      {!paid && !closed && <>
        <p>Ask the customer to scan the code and sign in to the account selected for this order. Their checkout shows the payment methods available on their device.</p>
        {paymentQr && <img src={paymentQr} alt={`Scan to pay for order ${digitalOrder.id}`} width={240} height={240} />}
        <a className="text-primary underline" href={digitalOrder.url} target="_blank" rel="noreferrer">Open customer payment link</a>
        {digitalPayment.isError && <p role="alert">Could not verify payment here. Check the order before handing it over.</p>}
      </>}
      <Button type="button" variant="outline" onClick={() => { setDigitalOrder(null); setPaymentQr(null); }}>
        Start another order
      </Button>
    </section>;
  }

  const categoryProducts = categoryItems.data?.pages.flatMap(page => page.items) ?? [];
  const visibleItems = category === null
    ? slots.map(slot => ({ key: slot.slot, id: slot.catalogItemId, name: slot.name, price: slot.price, imageUrl: slot.imageUrl }))
    : categoryProducts.map(item => ({ ...item, key: item.id }));
  const productsLoading = category === null ? loading : categoryItems.isPending;
  const productsError = category === null ? loadError : categoryItems.error?.message;
  const refreshProducts = () => category === null ? loadTopNine() : categoryItems.refetch();

  if (success) return <section className="mx-auto max-w-lg py-8" data-testid="speed-order-success"><div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-6 text-center"><CheckCircle2 className="mx-auto h-12 w-12 text-emerald-400" /><h1 className="mt-3 text-2xl font-bold">Order complete</h1><p className="mt-2">Order #{success.orderId} · ${success.total.toFixed(2)}</p><p className="text-sm text-muted-foreground">Change due: ${success.change.toFixed(2)}</p><Button className="mt-5 w-full min-h-12" onClick={() => setSuccess(null)}>Start another Speed Order</Button></div></section>;

  return <section className="mx-auto max-w-7xl space-y-5" data-testid="speed-order-screen">
    <header className="overflow-hidden rounded-3xl border bg-gradient-to-br from-primary/15 via-card to-amber-500/10 p-5 shadow-sm sm:p-7">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4"><div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-lg"><Zap className="h-7 w-7" /></div><div><p className="text-xs font-bold uppercase tracking-[0.2em] text-primary">MyOrder register</p><h1 className="mt-1 text-3xl font-black tracking-tight sm:text-4xl">Speed Order</h1><p className="mt-1 text-sm text-muted-foreground">Fast, visual register ordering for the MyOrder catalogue.</p></div></div>
        <a href="/staff/orders" className="inline-flex min-h-12 items-center gap-2 rounded-xl border bg-background px-4 text-sm font-bold shadow-sm transition-colors hover:bg-muted"><ClipboardList className="h-5 w-5" />Orders</a>
      </div>
      <div className="mt-5 flex flex-wrap gap-2 text-xs font-semibold text-muted-foreground"><span className="rounded-full border bg-background/80 px-3 py-1">MyOrder catalogue only</span><span className="rounded-full border bg-background/80 px-3 py-1">{itemCount} item{itemCount === 1 ? "" : "s"} in register</span>{selectedMember && <span className="rounded-full border bg-background/80 px-3 py-1">Customer: {selectedMember.name}</span>}</div>
    </header>
    <div className="rounded-2xl border bg-card p-4 shadow-sm"><div className="flex items-center gap-2"><UserRound className="h-5 w-5 text-primary" /><label className="text-base font-bold" htmlFor="member-search">Customer</label><span className="text-xs text-muted-foreground">Start here</span></div><div className="relative mt-3"><Search className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" /><Input id="member-search" disabled={busy !== null} className="h-12 pl-10 text-base" value={memberQuery} onChange={event => { setMemberQuery(event.target.value); setSelectedMember(null); }} placeholder="Search name or email" /></div>
      <Button type="button" variant="outline" className="mt-3 min-h-11 font-bold" disabled={busy !== null}
        onClick={() => void selectGuest()}>Guest</Button>
      {selectedMember ? <div className="mt-2 rounded-lg bg-primary/10 p-3 font-medium">{selectedMember.name}</div> : <div className="mt-2 max-h-44 overflow-y-auto rounded-lg border">{membersLoading ? <p className="p-3 text-sm text-muted-foreground">Loading members…</p> : members.length ? members.map(member => <button type="button" key={member.id} disabled={busy !== null} onClick={() => { setSelectedMember(member); setMemberQuery(member.name); }} className="block min-h-11 w-full border-b px-3 py-2 text-left text-sm last:border-0 hover:bg-muted">{member.name}</button>) : <p className="p-3 text-sm text-muted-foreground">No eligible members found.</p>}</div>}</div>
    <div className="rounded-2xl border bg-card p-4 shadow-sm sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <div><h2 className="flex items-center gap-2 text-lg font-black"><LayoutGrid className="h-5 w-5 text-primary" />Catalogue</h2><p className="mt-0.5 text-xs text-muted-foreground">Tap an item to add it to the register.</p></div>
        <Button size="sm" variant="ghost" aria-label="Refresh products" disabled={productsLoading}
          onClick={() => void refreshProducts()}>
          <RefreshCw className={`h-4 w-4 ${productsLoading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      <div role="group" aria-label="Product categories" className="mb-4 flex gap-2 overflow-x-auto pb-1">
        <Button type="button" variant={category === null ? "default" : "outline"} className="min-h-11 shrink-0 rounded-xl px-4 font-bold"
          aria-pressed={category === null} onClick={() => setCategory(null)}>Quick picks</Button>
        {categories.data?.categories.map(name => (
          <Button key={name} type="button" variant={category === name ? "default" : "outline"} className="min-h-11 shrink-0 rounded-xl px-4 font-bold"
            aria-pressed={category === name} onClick={() => setCategory(name)}>
            {name || "Uncategorized"}
          </Button>
        ))}
        {categories.isPending && <p className="self-center text-sm text-muted-foreground">Loading categories…</p>}
        {categories.isError && <Button variant="outline" onClick={() => void categories.refetch()}>Retry categories</Button>}
      </div>
      {productsLoading && <p role="status" className="p-4 text-sm text-muted-foreground">Loading products…</p>}
      {productsError && (
        <div role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm">
          <p>{productsError}</p>
          <Button className="mt-3" variant="outline" onClick={() => void (
            category !== null && categoryItems.isFetchNextPageError ? categoryItems.fetchNextPage() : refreshProducts()
          )}>Retry</Button>
        </div>
      )}
      {!productsLoading && !productsError && !visibleItems.some(item => item.id !== null) && (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          {categoryItems.hasNextPage && category !== null ? "No eligible products on this page." : "No eligible products are available."}
        </p>
      )}
      {visibleItems.some(item => item.id !== null) && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {visibleItems.map(({ key, id, name, price, imageUrl }) => id === null ? (
            <div key={key} className="min-h-44 rounded-2xl border border-dashed bg-muted/20" aria-label="Empty Speed Order slot" />
          ) : (
            <div key={key} className="relative flex min-h-44 flex-col overflow-hidden rounded-2xl border-2 bg-background shadow-sm transition-shadow hover:shadow-md">
              <button type="button" disabled={busy !== null} onClick={() => changeQuantity(id, 1)} className="group flex flex-1 flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <div className="relative h-24 overflow-hidden bg-muted">{imageUrl ? <img src={imageUrl} alt="" className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105" /> : <Package className="absolute inset-0 m-auto h-9 w-9 text-muted-foreground" />}<span className="absolute right-2 top-2 rounded-full bg-background/95 px-2 py-1 text-sm font-black shadow">${price?.toFixed(2)}</span></div>
                <span className="line-clamp-2 px-3 pt-2 text-sm font-black leading-tight">{name}</span>
                <span className="mt-auto px-3 pb-2 text-xs font-semibold text-primary">Tap to add</span>
              </button>
              <div className="flex items-center justify-between border-t bg-muted/60 px-1">
                <button type="button" disabled={busy !== null} aria-label={`Remove ${name}`} className="min-h-11 rounded-lg px-3 font-bold hover:bg-background" onClick={() => changeQuantity(id, -1)}>
                  <Minus className="h-4 w-4" />
                </button>
                <span className="min-w-8 text-center text-lg font-black">{quantities[id] ?? 0}</span>
                <button type="button" disabled={busy !== null} aria-label={`Add ${name}`} className="min-h-11 rounded-lg px-3 font-bold hover:bg-background" onClick={() => changeQuantity(id, 1)}>
                  <Plus className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {category !== null && categoryItems.hasNextPage && !categoryItems.isFetchNextPageError && (
        <Button className="mt-3" variant="outline" disabled={categoryItems.isFetching}
          onClick={() => void categoryItems.fetchNextPage()}>
          {categoryItems.isFetchingNextPage ? "Loading more…" : "Load more products"}
        </Button>
      )}
    </div>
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
    <label className="block rounded-xl border bg-card p-4 text-sm font-semibold">
      Payment method
      <select className="mt-2 block w-full rounded-md border bg-background p-2" value={paymentMethod}
        disabled={busy !== null} onChange={event => {
          setPaymentMethod(event.target.value === "paypal" ? "paypal" : "cash");
          invalidateReview();
        }}>
        <option value="cash">Cash</option>
        <option value="paypal" disabled={!selectedMember || !!selectedMember.terms}>Card, Venmo, Apple Pay, Google Pay or PayPal</option>
      </select>
      {selectedMember?.terms && <span className="mt-2 block font-normal text-muted-foreground">Guest orders accept cash. Select a member for digital payment.</span>}
    </label>
    <div className="sticky bottom-20 z-20 rounded-xl border bg-card p-4 shadow-xl md:bottom-4"><div className="flex items-center justify-between"><div className="flex items-center gap-2"><ShoppingBasket className="h-5 w-5" /><span className="font-semibold">{itemCount} item{itemCount === 1 ? "" : "s"}</span></div>{quote && <span className="text-xl font-bold">${quote.tenderDue.toFixed(2)}</span>}</div>{quote && <div className="mt-3 space-y-1 rounded-lg bg-muted p-3 text-sm"><div className="flex justify-between"><span>Merchandise</span><span>${quote.merchandiseSubtotal.toFixed(2)}</span></div><div className="flex justify-between"><span>Tax</span><span>${quote.customerTax.toFixed(2)}</span></div><div className="flex justify-between font-bold"><span>Server total</span><span>${quote.finalAmountDue.toFixed(2)}</span></div></div>}<label className="mt-3 flex items-start gap-2 text-xs"><input type="checkbox" className="mt-1 h-4 w-4" checked={accepted} onChange={event => { setAccepted(event.target.checked); invalidateReview(); }} /><span>{selectedMember?.terms && <span className="mb-2 block whitespace-pre-wrap">{selectedMember.terms.text}</span>}{FINAL_SALE_TEXT}{selectedMember?.terms && " I confirm the guest accepted the customer terms."}</span></label>{actionError && <div role="alert" className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">{actionError}</div>}{quote && pickupLocations.length > 0 && <div className="mt-3 text-xs text-muted-foreground">Pickup: {pickupLocations.find(location => location.locationId === pickupLocationId)?.locationName} · {pickupAt === "immediate" ? "as soon as available" : pickupLocations.flatMap(location => location.slots).find(slot => slot.at === pickupAt)?.label}</div>}<Button className="mt-3 min-h-12 w-full text-base" disabled={!selectedMember || !lines.length || !accepted || !pickupSelected || busy !== null} onClick={() => void (quote ? placeOrder() : reviewOrder())}>{busy ? "Working…" : quote ? (paymentMethod === "cash" ? "Place cash order" : "Create order & show payment QR") : "Review server total"}</Button></div>
  </section>;
}
