import { StaffSupportInbox } from "@/components/zappy-support-chat";
import { BackToSpeedOrder, useOrderAttention, useSpeedOrderEntry } from "@/components/speed-order-navigation";
import { SupervisorOrderEditor } from "@/components/SupervisorOrderEditor";
import { OrderCardDetails } from "@/components/OrderCardDetails";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@clerk/react";
import { getGetOrderQueryKey, useGetOrder, useListOrders, useGetCurrentUser, type Order } from "@workspace/api-client-react";
import { Link } from "wouter";
import { canAccessStaffRoute } from "@/lib/routingPolicy";
import { Plus, Package, Clock, ShieldAlert, ShoppingCart } from "lucide-react";
import AnimatedHourglass from "@/components/AnimatedHourglass";
import { CustomerOrderStage } from "@/components/CustomerOrderStage";
import { SupervisorDelayedOrders } from "@/components/SupervisorDelayedOrders";
import { normalizeNotificationRole } from "@/hooks/usePushNotifications";
import { OrderCourier } from "@/components/OrderCourier";
import { staffFulfillmentAction, staffVisibleFulfillmentState } from "@/lib/staffFulfillmentAction";

type StaffGroup = { id: number; provider: string; method: string; status: string };
type StaffOrder = Order & { fulfillmentStatus?: string | null; fulfillmentGroups?: StaffGroup[]; acceptedAt?: string | null };
const canPrepare = (order: StaffOrder) => order.status !== "closed_for_payment_review" && (order.paymentStatus === "paid" ||
  (order.paymentStatus === "unpaid" && (order.selectedPaymentMethod ?? order.paymentMethod) === "cash"));

const CLOSED_ORDER_STATES = new Set(["completed", "cancelled", "canceled", "refunded", "voided", "archived", "delivered", "closed_for_payment_review"]);

function CashCloseout({ order, getToken, onClosed }: {
  order: Order; getToken: () => Promise<string | null>; onClosed: () => Promise<void>;
}) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => `order-card-${order.id}-${crypto.randomUUID()}`);
  const [drawerRequested, setDrawerRequested] = useState(false);
  const [drawerMessage, setDrawerMessage] = useState("");
  async function openDrawer() {
    if (busy || drawerRequested) return;
    setBusy(true);
    try {
      const token = await getToken();
      setDrawerRequested(true);
      const res = await fetch(`/api/orders/${order.id}/closeout`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "open_cash_drawer" }),
      });
      const body = await res.json();
      setDrawerMessage(res.ok && body.sent ? "Drawer command sent. Collect cash before closing." :
        body.error ?? "Verify drawer with supervisor.");
    } catch { setDrawerMessage("Check drawer at register before continuing."); }
    finally { setBusy(false); }
  }
  async function close() {
    setBusy(true);
    setError(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/orders/${order.id}/closeout`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethod: "cash", amountTendered: amount, idempotencyKey: key }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Cash closeout could not be completed.");
      await onClosed();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Cash closeout could not be completed.");
    } finally { setBusy(false); }
  }
  return <div className="mt-3 space-y-2 rounded-lg border p-3">
    <button type="button" disabled={busy || drawerRequested} onClick={() => void openDrawer()}
      className="w-full rounded-lg border p-2 text-sm disabled:opacity-50">Open cash drawer</button>
    {drawerMessage && <p role="status" className="text-sm">{drawerMessage}</p>}
    <label className="block text-sm">Cash received
      <input aria-label={`Cash received for order ${order.id}`} inputMode="decimal" value={amount}
        onChange={event => setAmount(event.target.value)} disabled={busy}
        className="mt-1 block w-full rounded border bg-background p-2" />
    </label>
    <button type="button" disabled={busy || !/^\d{1,7}(\.\d{1,2})?$/.test(amount) || Number(amount) < Number(order.remainingTenderAmount ?? order.total)}
      onClick={() => void close()} className="w-full rounded-lg bg-primary p-2 text-sm text-primary-foreground disabled:opacity-50">
      {busy ? "Closing…" : "Confirm cash received & close"}
    </button>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

function StatusBadge({ status }: { status: string }) {
  const cls = `status-${status.toLowerCase()}`;
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${cls} uppercase tracking-wide`}>
      {status === "closed_for_payment_review" ? "Closed — payment review" : status}
    </span>
  );
}

function PaymentBadge({ status }: { status: string }) {
  const paid = status === "paid";
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border uppercase tracking-wide ${
      paid
        ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/25"
        : "bg-muted/30 text-muted-foreground border-border/50"
    }`}>
      {status}
    </span>
  );
}

export default function Orders() {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();
  const speedOrderEntry = useSpeedOrderEntry();
  const { unreadIds } = useOrderAttention();
  const { data, isLoading } = useListOrders(
    { limit: 50 },
    { query: { queryKey: ["listOrders"] } }
  );
  const { data: user } = useGetCurrentUser({ query: { queryKey: ["getCurrentUser"] } });
  const userRole = normalizeNotificationRole(user?.role);
  const isCustomer = userRole === "user";
  const isSupervisor = ["global_admin", "admin", "supervisor"].includes(userRole);
  const [reviewMode, setReviewMode] = useState(false);
  const [reviewCursor, setReviewCursor] = useState<number | null>(null);
  const [reviewNextCursor, setReviewNextCursor] = useState<number | null>(null);
  const [staffOrders, setStaffOrders] = useState<StaffOrder[]>([]);
  const [staffLoading, setStaffLoading] = useState(false);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [actioningOrderId, setActioningOrderId] = useState<number | null>(null);

  const refreshStaffOrders = useCallback(async () => {
    if (isCustomer) return;
    setStaffLoading(true);
    try {
      const token = await getToken();
      const response = await fetch(reviewMode && isSupervisor ? `/api/admin/orders/payment-review?limit=50${reviewCursor ? `&beforeId=${reviewCursor}` : ""}` : "/api/shift-queue/orders", { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 403 ? "You are not authorized to view operational orders." : "Could not load operational orders.");
      const payload = await response.json() as { orders?: StaffOrder[]; nextBeforeId?: number | null };
      setStaffOrders(Array.isArray(payload.orders) ? payload.orders : []);
      setReviewNextCursor(payload.nextBeforeId ?? null);
      setStaffError(null);
    } catch (error) {
      setStaffError(error instanceof Error ? error.message : "Could not load operational orders.");
    } finally {
      setStaffLoading(false);
    }
  }, [getToken, isCustomer, isSupervisor, reviewMode, reviewCursor]);

  useEffect(() => { void refreshStaffOrders(); }, [refreshStaffOrders, unreadIds]);

  // The API enforces tenant and ownership scoping; customers see only their own persisted orders.
  const visibleOrders = useMemo(() => isCustomer ? (data?.orders ?? []) : staffOrders, [data?.orders, isCustomer, staffOrders]);
  const liveOrderId = useMemo(() => {
    const live = visibleOrders.filter(order => !CLOSED_ORDER_STATES.has(order.status.toLowerCase()));
    return live.sort((a, b) => b.id - a.id)[0]?.id ?? 0;
  }, [visibleOrders]);
  const { data: liveOrder, isLoading: isLiveLoading } = useGetOrder(
    liveOrderId,
    { query: { enabled: isCustomer && liveOrderId > 0, queryKey: getGetOrderQueryKey(liveOrderId) } },
  );

  const hasPendingOrders = visibleOrders.some(o =>
    o.status === "pending" || o.status === "processing"
  );

  const advanceOrder = useCallback(async (order: StaffOrder, group?: StaffGroup, completeDelivery = false) => {
    if (!canPrepare(order) || actioningOrderId !== null) return;
    const state = staffVisibleFulfillmentState(group?.status ?? order.fulfillmentStatus ?? order.status);
    const next = state === "ready" ? "completed" : state === "in_progress" || state === "processing" ? "ready" : "in_progress";
    const uber = (group?.method ?? order.deliveryMethod) === "uber_direct";
    setActioningOrderId(order.id);
    setStaffError(null);
    try {
      const token = await getToken();
      const send = async (endpoint: string, body?: Record<string, string>, method = "POST") => {
        const response = await fetch(endpoint, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          const result = await response.json().catch(() => null) as { error?: string; state?: string } | null;
          throw new Error(result?.error ?? result?.state?.replaceAll("_", " ") ?? "Order action was not accepted.");
        }
      };
      if (group && (completeDelivery || !uber || state !== "ready")) {
        if (next === "in_progress" && !order.acceptedAt) await send(`/api/orders/${order.id}/claim`, {});
        await send(`/api/orders/${order.id}/fulfillment-groups/${group.id}/status`, { status: next }, "PATCH");
      } else if (!group && (completeDelivery || !uber || state !== "ready")) {
        const action = next === "in_progress"
          ? { endpoint: `/api/orders/${order.id}/claim`, body: {} }
          : staffFulfillmentAction(order.id, next, isSupervisor);
        await send(action.endpoint, action.body);
      }
      if (!completeDelivery && uber && (next === "ready" || state === "ready") && order.paymentStatus === "paid") {
        await send(`/api/orders/${order.id}/courier/request`, {});
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Order action was not accepted.";
      await refreshStaffOrders();
      setStaffError(message);
      return;
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["order-courier", order.id] });
      setActioningOrderId(null);
    }
    await refreshStaffOrders();
  }, [actioningOrderId, getToken, isSupervisor, queryClient, refreshStaffOrders]);

  if (isCustomer) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight" data-testid="text-title">Order Status</h1>
          <p className="text-muted-foreground text-sm mt-1">The order being prepared right now.</p>
        </div>
        {isLoading || (liveOrderId > 0 && isLiveLoading) ? (
          <div className="flex flex-col items-center justify-center py-24 gap-6">
            <AnimatedHourglass size={160} message="Loading your order..." />
          </div>
        ) : liveOrder ? (
          <CustomerOrderStage order={liveOrder} />
        ) : (
          <div className="glass-card rounded-2xl flex flex-col items-center justify-center py-20 text-center px-6" data-testid="text-empty-state">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center mb-4">
              <ShoppingCart size={24} className="text-primary" />
            </div>
            <h3 className="font-semibold text-base mb-2">No order is being prepared</h3>
            <p className="text-sm text-muted-foreground max-w-xs mb-6">When you place an order, the hourglass and preparation updates show up here.</p>
            <Link href="/cart" className="inline-flex items-center gap-2 text-sm font-semibold bg-primary text-primary-foreground px-5 py-2.5 rounded-xl hover:opacity-90 transition-all">
              <ShoppingCart size={15} />
              My Cart
            </Link>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight" data-testid="text-title">
            {isCustomer ? "My Orders" : reviewMode ? "Payment review archive" : "Orders"}
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            {isCustomer
              ? "Showing only orders that belong to your signed-in account."
              : "Operational handling has moved to Shift / Queue; this page remains tenant-scoped order history."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isSupervisor && <button type="button" className="rounded-xl border px-4 py-3 text-sm" onClick={() => { setReviewMode(!reviewMode); setReviewCursor(null); }}>{reviewMode ? "Active checks" : "Payment review archive"}</button>}
          {reviewMode && <>
            <button type="button" className="rounded border px-3 py-2 text-sm" disabled={staffLoading || !reviewCursor} onClick={() => setReviewCursor(null)}>Latest review closures</button>
            <button type="button" className="rounded border px-3 py-2 text-sm" disabled={staffLoading || !reviewNextCursor} onClick={() => setReviewCursor(reviewNextCursor)}>Older review closures</button>
          </>}

          {canAccessStaffRoute(user?.role) && <BackToSpeedOrder />}
          <Link
            href="/catalog"
            className="shrink-0 inline-flex items-center gap-2 text-sm font-semibold bg-primary text-primary-foreground px-5 py-3 rounded-xl hover:opacity-90 transition-all shadow-lg shadow-primary/20"
            data-testid="link-new-order"
          >
            <Plus size={16} />
            Catalogue
          </Link>
          </div>
      </div>

      {canAccessStaffRoute(user?.role) && <StaffSupportInbox />}
      {isSupervisor && <SupervisorDelayedOrders />}

      {staffError && <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" role="alert">{staffError}</div>}
      {isLoading || staffLoading ? (
        <div className="flex flex-col items-center justify-center py-24 gap-6">
          <AnimatedHourglass size={160} message="Loading your orders..." />
        </div>
      ) : visibleOrders.length === 0 ? (
        <div className="glass-card rounded-2xl flex flex-col items-center justify-center py-20 text-center px-6" data-testid="text-empty-state">
          <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center mb-4">
            {isCustomer ? <ShieldAlert size={24} className="text-primary" /> : <Package size={24} className="text-primary" />}
          </div>
          <h3 className="font-semibold text-base mb-2">
            {isCustomer ? "No orders yet" : "No orders yet"}
          </h3>
          <p className="text-sm text-muted-foreground max-w-xs mb-6">
            {isCustomer
              ? "Orders placed from your signed-in account will appear here."
              : "Place your first order to get started."}
          </p>
          <Link
            href="/catalog"
            className="inline-flex items-center gap-2 text-sm font-semibold bg-primary text-primary-foreground px-5 py-2.5 rounded-xl hover:opacity-90 transition-all"
          >
            <Plus size={15} />
            Place First Order
          </Link>
        </div>
      ) : (
        <>
          {/* Pending orders banner with hourglass */}
          {hasPendingOrders && (
            <div className="glass-card rounded-2xl p-5 border border-primary/20 bg-primary/5">
              <div className="flex items-start gap-4">
                <Clock size={18} className="text-primary mt-0.5 shrink-0" />
                <div>
                  <div className="text-sm font-semibold text-primary mb-0.5">Orders In Progress</div>
                  <div className="text-xs text-muted-foreground">
                    You have orders being processed. You'll receive a notification when they're ready.
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Compact fulfillment cards: one column on phones, two on tablets, three on wide CSR screens. */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3" data-testid="orders-card-grid">
            {visibleOrders.map(order => {
              const lifecycle = staffVisibleFulfillmentState((order as Order & { fulfillmentStatus?: string | null }).fulfillmentStatus ?? order.status);
              const uber = order.deliveryMethod === "uber_direct";
              const preparing = lifecycle === "in_progress" || lifecycle === "processing";
              const groups = (order as StaffOrder).fulfillmentGroups ?? [];
              const uberGroup = groups.find(group => group.method === "uber_direct");
              const cashDue = order.status !== "closed_for_payment_review" && order.paymentStatus === "unpaid" && (order.selectedPaymentMethod ?? order.paymentMethod) === "cash";
              const actionLabel = lifecycle === "ready" ? "Complete" : preparing
                ? uber ? (cashDue ? "Mark ready for delivery" : "Ready & request Uber")
                  : order.deliveryMethod === "csr_delivery" ? "Ready for delivery" : "Ready for pickup"
                : "Claim & start";
              return (
              <div
                key={order.id}
                className="glass-card card-hover-glow rounded-2xl p-4 min-w-0 group"
                data-testid={`row-order-${order.id}`}
              >
                <Link href={`/orders/${order.id}`} state={speedOrderEntry} className="block">
                  <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <div className="text-sm font-bold font-mono text-primary group-hover:underline" data-testid={`link-order-${order.id}`}>#{order.id}</div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {new Date(order.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="text-base font-bold font-mono">${order.total.toLocaleString(undefined, { minimumFractionDigits: 2 })}</div>
                </div>
                <div className="flex items-end justify-between gap-3">
                  <div className="text-sm font-medium text-foreground/80 truncate min-w-0">{order.customerName || "—"}</div>
                  <div className="flex flex-wrap justify-end gap-2 shrink-0">
                    {unreadIds.includes(order.id) && <span className="rounded-full bg-cyan-200 px-2 text-xs font-bold text-slate-900">New</span>}
                    <StatusBadge status={order.status} />
                    <PaymentBadge status={order.paymentStatus} />
                  </div>
                </div>
                  <OrderCardDetails order={order} />
                </Link>
                <ul className="mt-3 space-y-1 border-t pt-2 text-sm" aria-label={`Items in order ${order.id}`}>
                  {order.items.map(item => <li key={item.id} className="flex justify-between gap-2">
                    <span>{item.quantity} × {item.catalogItemName}</span>
                    <span>${Number(item.totalPrice).toFixed(2)}</span>
                  </li>)}
                </ul>
                {uber && order.deliveryFee != null && <p className="mt-2 text-xs text-muted-foreground">Uber fee in order total: ${order.deliveryFee.toFixed(2)}</p>}
                {uber && <OrderCourier orderId={order.id} busy={actioningOrderId !== null} request={
                  (uberGroup?.status ?? lifecycle) === "ready" && order.paymentStatus === "paid"
                    ? () => void advanceOrder(order, uberGroup) : undefined
                } complete={(uberGroup?.status ?? lifecycle) === "ready" && order.paymentStatus === "paid"
                  ? () => void advanceOrder(order, uberGroup, true) : undefined} />}
                {isSupervisor && <SupervisorOrderEditor order={order} getToken={getToken} onSaved={refreshStaffOrders} />}
                {cashDue && (
                  <CashCloseout order={order} getToken={getToken} onClosed={refreshStaffOrders} />
                )}
                {groups.length > 0 && canPrepare(order) && groups.filter(group => group.provider !== "cj").map(group => {
                  const stage = staffVisibleFulfillmentState(group.status);
                  if (!["submitted", "in_progress", "ready"].includes(stage ?? "") ||
                      (stage === "ready" && (cashDue || group.method === "uber_direct"))) return null;
                  const label = stage === "submitted" ? "Claim & start" : stage === "ready" ? "Complete"
                    : group.method === "pickup" ? "Ready for pickup"
                    : group.method === "uber_direct" && !cashDue ? "Ready & request Uber" : "Ready for delivery";
                  return <button key={group.id} type="button" className="mt-3 w-full rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-60"
                    disabled={actioningOrderId !== null} onClick={() => void advanceOrder(order, group)}>{label}{groups.length > 1 ? ` · ${group.provider}` : ""}</button>;
                })}
                {groups.length === 0 && canPrepare(order) && (lifecycle !== "ready" || (!uber && !cashDue)) ? (
                  <button type="button" className="mt-3 w-full rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-60" disabled={actioningOrderId !== null} onClick={() => void advanceOrder(order as Order & { fulfillmentStatus?: string | null })} data-testid={`button-order-action-${order.id}`}>
                    {actioningOrderId === order.id ? "Updating…" : actionLabel}
                  </button>
                ) : order.status === "closed_for_payment_review" ? <p className="mt-3 text-xs text-amber-300">Closed for payment review. Payment remains unresolved; no fulfillment or payment can be initiated here.</p> : !canPrepare(order) ? (
                  <p className="mt-3 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200" data-testid={`payment-pending-${order.id}`}>Awaiting verified payment — not available for fulfillment.</p>
                ) : null}
              </div>
            )})}
          </div>
        </>
      )}
    </div>
  );
}
