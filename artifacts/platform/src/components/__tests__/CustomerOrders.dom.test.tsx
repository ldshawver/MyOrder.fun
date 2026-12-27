// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CustomerOrders } from "../CustomerOrders";
import type { UserProfile } from "@workspace/api-client-react";
import type { OrderEvent } from "@/hooks/useOrderEvents";

const auth = vi.hoisted(() => ({ sessionId: "session", userId: "clerk-customer", getToken: async () => "token" }));
const events = vi.hoisted(() => ({ receive: (_event: OrderEvent) => {} }));
vi.mock("@clerk/react", () => ({ useAuth: () => auth }));
vi.mock("@/components/AnimatedHourglass", () => ({ default: () => null }));
vi.mock("@/hooks/useOrderEvents", () => ({ useOrderEvents: (handler: (event: OrderEvent) => void, enabled = true) => {
  if (enabled) events.receive = handler;
} }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const now = "2026-12-27T16:00:00Z";
const base = { status: "ready", fulfillmentStatus: "ready", paymentStatus: "paid", selectedPaymentMethod: "paypal",
  deliveryMethod: "pickup", total: 20, createdAt: now, updatedAt: now, serverNow: now };
const user = { id: 12, clerkId: "clerk-customer", role: "user", status: "approved", isActive: true } as UserProfile;
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
type FixtureOrder = typeof base & { id: number };
let active: FixtureOrder[];
let history: FixtureOrder[];
let optionsByOrder: Record<number, { pickupInstructions: string | null; deliveryMethod: string }>;
let pageDelay: (() => Promise<void>) | null;
let denied: boolean;
const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

async function waitFor(check: () => void) {
  for (let i = 0; i < 100; i++) {
    try { check(); return; } catch { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
  }
  check();
}

async function refresh() {
  await act(async () => { await client.invalidateQueries({ queryKey: ["listOrders", "customer-status"] }); });
}

beforeEach(() => {
  auth.userId = user.clerkId;
  auth.sessionId = "session";
  active = [
    { ...base, id: 1 },
    { ...base, id: 2, status: "preparing", fulfillmentStatus: "preparing" },
    { ...base, id: 3, deliveryMethod: "uber_direct" },
    { ...base, id: 4, paymentStatus: "unpaid" },
  ];
  history = [{ ...base, id: 5, status: "completed", fulfillmentStatus: "completed" }];
  optionsByOrder = {
    1: { pickupInstructions: "Use Side Door A.", deliveryMethod: "pickup" },
    2: { pickupInstructions: null, deliveryMethod: "pickup" },
    3: { pickupInstructions: "PRIVATE PICKUP", deliveryMethod: "uber_direct" },
    4: { pickupInstructions: "NOT CLEARED", deliveryMethod: "pickup" },
  };
  denied = false;
  pageDelay = null;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.startsWith("/api/orders/customer-status")) {
      if (denied) return respond({ error: "Not found" }, 403);
      const page = Number(new URL(path, "https://test.invalid").searchParams.get("page"));
      if (page > 1 && pageDelay) await pageDelay();
      return respond({ activeOrders: active, history: page > 1 ? [] : history, historyPage: page, hasMoreHistory: page === 1 });
    }
    const id = Number(path.match(/\/orders\/(\d+)\/stage/)?.[1]);
    return id && optionsByOrder[id] ? respond({ preparerName: null, ...optionsByOrder[id] }) : respond({}, 404);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}><CustomerOrders user={user} /></QueryClientProvider>));
}

const card = (id: number) => host.querySelector(`[data-testid="customer-active-order-${id}"]`);

it("shows all active orders, owner pickup instructions, pending fallback and no delivery/payment directions, then moves closed orders to history", async () => {
  await render();
  await waitFor(() => expect(card(1)?.textContent).toContain("Use Side Door A."));
  expect(card(1)?.textContent).toContain("Ready for pickup");
  expect(card(1)?.querySelector('a[href="/orders/1"]')).not.toBeNull();
  expect(card(2)?.textContent).toContain("Pickup instructions are pending");
  expect(card(3)?.querySelector('[data-testid="customer-pickup-instructions"]')).toBeNull();
  expect(host.textContent).not.toContain("PRIVATE PICKUP");
  expect(card(4)?.textContent).toContain("Payment not confirmed");
  expect(host.textContent).not.toContain("NOT CLEARED");
  expect(host.querySelector('[data-testid="customer-history-order-5"]')).not.toBeNull();
  // A stage update alone is not a parent close: remain visible.
  active = active.map(order => order.id === 1 ? { ...order, fulfillmentStatus: "completed", updatedAt: "2026-12-27T16:05:00Z" } : order);
  await refresh();
  await waitFor(() => expect(card(1)?.textContent).toContain("Awaiting order closeout"));
  // Reassignment invalidates old instructions immediately and uses the new stage response.
  optionsByOrder[2] = { pickupInstructions: "Use Door B.", deliveryMethod: "pickup" };
  active = active.map(order => order.id === 2 ? { ...order, updatedAt: "2026-12-27T16:06:00Z" } : order);
  await refresh();
  await waitFor(() => expect(card(2)?.textContent).toContain("Use Door B."));
  // Persisted parent closure moves only that order out of live tracking.
  history = [{ ...active[0]!, status: "completed" }, ...history];
  active = active.filter(order => order.id !== 1);
  await refresh();
  await waitFor(() => expect(card(1)).toBeNull());
  expect(host.querySelector('[data-testid="customer-history-order-1"]')).not.toBeNull();
  expect(card(2)).not.toBeNull();
});

it("keeps the active orders visible while history pages load and clears data when auth fails", async () => {
  await render();
  await waitFor(() => expect(card(1)).not.toBeNull());
  let finishPage!: () => void;
  pageDelay = () => new Promise(resolve => { finishPage = resolve; });
  await act(async () => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Older orders")!.click());
  expect(card(1)).not.toBeNull();
  expect(host.textContent).toContain("Loading order history");
  await act(async () => finishPage());
  await waitFor(() => expect(host.textContent).toContain("Page 2"));
  expect(card(1)).not.toBeNull();
  // A denied response must hide previously authenticated order data.
  pageDelay = null;
  denied = true;
  await refresh();
  await waitFor(() => expect(card(1)).toBeNull());
  expect(host.textContent).toContain("Please sign in");
});

it("does not display or fetch another account's orders from stale auth state", async () => {
  auth.userId = "another-clerk";
  await render();
  expect(host.textContent).toContain("Please sign in");
  expect(fetch).not.toHaveBeenCalled();
});
