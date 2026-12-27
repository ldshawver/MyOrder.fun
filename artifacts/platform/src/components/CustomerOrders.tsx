import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@clerk/react";
import type { UserProfile } from "@workspace/api-client-react";
import { Link } from "wouter";
import { ShoppingCart } from "lucide-react";
import { CustomerOrderStage, type StageOrder } from "@/components/CustomerOrderStage";
import AnimatedHourglass from "@/components/AnimatedHourglass";
import { useOrderEvents } from "@/hooks/useOrderEvents";
import { customerOrderStatusLabel } from "@/lib/orderTracker";

type CustomerOrderSummary = StageOrder & { total: number };
type CustomerOrderStatus = {
  activeOrders: CustomerOrderSummary[];
  history: CustomerOrderSummary[];
  historyPage: number;
  hasMoreHistory: boolean;
};

const money = (value: number) => value.toLocaleString("en-US", { style: "currency", currency: "USD" });
const dateLabel = (value: string | Date) => new Date(value).toLocaleString();

export function CustomerOrders({ user }: { user: UserProfile }) {
  const { getToken, sessionId, userId, orgId } = useAuth();
  const queryClient = useQueryClient();
  const [historyPage, setHistoryPage] = useState(1);
  const authorized = !!sessionId && !!userId && userId === user.clerkId && user.isActive === true && user.status === "approved";
  // Keep the query under the existing listOrders prefix so checkout
  // invalidation also refreshes the active-order screen.
  const scope = [sessionId, userId, orgId ?? null, user.id, user.tenantId ?? null];
  const queryPrefix = ["listOrders", "customer-status", ...scope];
  const status = useQuery({
    queryKey: [...queryPrefix, historyPage],
    enabled: authorized,
    queryFn: async ({ signal }) => {
      const token = await getToken();
      if (!token) throw Object.assign(new Error("Sign in to view your orders"), { status: 401 });
      const response = await fetch(`/api/orders/customer-status?page=${historyPage}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal,
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok || response.redirected) throw Object.assign(new Error("Order status could not be refreshed"), { status: response.redirected ? 401 : response.status, data: result });
      if (!result || typeof result !== "object" || !("activeOrders" in result) || !Array.isArray(result.activeOrders)
          || !("history" in result) || !Array.isArray(result.history)) throw new Error("Invalid customer order status");
      return result as CustomerOrderStatus;
    },
    // Keep active orders visible while independently paging through history,
    // but never reuse another auth/session/tenant's cached response.
    placeholderData: (previous, previousQuery) => previousQuery && queryPrefix.every((value, index) => previousQuery.queryKey[index] === value)
      ? previous : undefined,
    refetchInterval: 8000,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: false,
  });

  useOrderEvents(event => {
    if (event.customerId === user.id) void queryClient.invalidateQueries({ queryKey: queryPrefix });
  }, authorized);

  const failedStatus = status.error && "status" in status.error ? Number(status.error.status) : null;
  const denied = failedStatus === 401 || failedStatus === 403 || failedStatus === 404;
  const data = authorized && !denied ? status.data : undefined;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl md:text-3xl font-bold tracking-tight" data-testid="text-title">Order Status</h1>
        <p className="text-muted-foreground text-sm mt-1">Track every active order until the store closes it. Updates appear here automatically.</p>
      </div>
      {(!authorized || denied) ? (
        <section role="alert" className="rounded-xl border p-4">Please sign in to your customer account to view your orders.</section>
      ) : status.isPending ? (
        <div className="flex flex-col items-center justify-center py-24 gap-6"><AnimatedHourglass size={160} message="Loading your orders..." /></div>
      ) : (
        <>
          {status.isError && <div role="alert" className="rounded-xl border border-amber-500/40 p-4 text-sm">
            {data ? "Could not refresh your orders. Showing the last confirmed status." : "Could not load your orders."}
            <button type="button" className="ml-2 underline font-semibold" onClick={() => void status.refetch()}>Retry</button>
          </div>}
          {data && <>
            <section aria-label="Active orders" className="space-y-5" data-testid="customer-active-orders">
              <h2 className="text-lg font-semibold">Active orders</h2>
              {data.activeOrders.length === 0 ? (
                <div className="glass-card rounded-2xl flex flex-col items-center justify-center py-12 text-center px-6" data-testid="text-empty-state">
                  <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center mb-4"><ShoppingCart size={24} className="text-primary" /></div>
                  <h3 className="font-semibold">No active orders</h3>
                  <p className="text-sm text-muted-foreground mt-1 mb-4">New orders and their live status will appear here.</p>
                  <Link href="/cart" className="rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">My Cart</Link>
                </div>
              ) : data.activeOrders.map(order => (
                <article key={order.id} className="space-y-3" data-testid={`customer-active-order-${order.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-lg font-semibold">Order #{order.id}</h3>
                      <p className="text-xs text-muted-foreground">{dateLabel(order.createdAt)} · {money(order.total)}</p>
                    </div>
                    <Link href={`/orders/${order.id}`} className="rounded-lg border px-4 py-2 text-sm font-semibold">
                      Order #{order.id} details
                    </Link>
                  </div>
                  <CustomerOrderStage order={order} subscribeToEvents={false} />
                </article>
              ))}
            </section>

            <section aria-label="Order history" className="space-y-3" data-testid="customer-order-history">
              <h2 className="text-lg font-semibold">Order history</h2>
              {status.isPlaceholderData ? <p role="status" className="text-sm text-muted-foreground">Loading order history…</p> : data.history.length === 0 ? <p className="text-sm text-muted-foreground">No closed orders on this page.</p> : (
                <div className="divide-y rounded-xl border">
                  {data.history.map(order => (
                    <Link key={order.id} href={`/orders/${order.id}`} className="flex flex-wrap justify-between gap-3 p-4 hover:bg-muted/40" data-testid={`customer-history-order-${order.id}`}>
                      <div><div className="font-semibold">Order #{order.id}</div><p className="text-xs text-muted-foreground">{dateLabel(order.createdAt)}</p></div>
                      <div className="text-right"><p className="font-semibold">{money(order.total)}</p><p className="text-xs text-muted-foreground">{customerOrderStatusLabel(order)}</p></div>
                    </Link>
                  ))}
                </div>
              )}
              {(historyPage > 1 || data.hasMoreHistory) && <div className="flex items-center gap-2">
                <button type="button" className="rounded border px-3 py-2 text-sm disabled:opacity-50" disabled={historyPage === 1 || status.isPlaceholderData} onClick={() => setHistoryPage(page => page - 1)}>Newer orders</button>
                <span className="text-xs text-muted-foreground">Page {historyPage}</span>
                <button type="button" className="rounded border px-3 py-2 text-sm disabled:opacity-50" disabled={!data.hasMoreHistory || status.isPlaceholderData} onClick={() => setHistoryPage(page => page + 1)}>Older orders</button>
              </div>}
            </section>
          </>}
        </>
      )}
    </div>
  );
}
