// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  sessionId: "customer-1-session",
  getToken: vi.fn(async () => "fixture-token"),
  user: { id: 1, clerkId: "synthetic-user", role: "user", contactPhone: "+19165550123" },
  cart: [{ id: 12, name: "Synthetic Item", price: 10, quantity: 1 }],
  addItem: vi.fn(), removeItem: vi.fn(),
  mutation: { mutate: vi.fn() },
}));
// Happy DOM has no compositor; test reduced-motion behavior here and the
// normal animated presentation in the real-browser fixture.
vi.mock("framer-motion", async importActual => ({ ...await importActual<typeof import("framer-motion")>(), useReducedMotion: () => true }));
vi.mock("@clerk/react", () => ({ useAuth: () => ({ getToken: fixture.getToken, userId: fixture.user.clerkId, sessionId: fixture.sessionId, orgId: "fixture-tenant" }) }));
vi.mock("@/contexts/BrandContext", () => ({ useBrand: () => ({ brand: "alavont" }) }));
vi.mock("@/contexts/CartContext", () => ({ useCart: () => ({ cart: fixture.cart, coupon: null, itemCount: 1, cartTotal: 10, addItem: fixture.addItem, removeItem: fixture.removeItem }) }));
vi.mock("@/hooks/usePushNotifications", () => ({ normalizeNotificationRole: () => "user", usePushNotifications: () => ({ notifyOrderPlaced: vi.fn() }) }));
vi.mock("@/components/StorefrontClosureNotice", () => ({ useStorefrontClosure: () => ({ data: null }) }));
vi.mock("@/components/CatalogNotice", () => ({ CatalogNotice: () => null }));
vi.mock("@/components/PayPalCheckoutButton", () => ({ PayPalCheckoutButton: () => null }));
vi.mock("@workspace/api-client-react", () => ({
  useGetCurrentUser: () => ({ data: fixture.user }),
  useListCatalogItems: () => ({ data: { items: [] } }),
  useGetCatalogItem: () => ({}),
  useCreateOrder: () => fixture.mutation,
  useAiUpsellSuggestions: () => fixture.mutation,
}));

import AiConcierge from "../ai-concierge";
import NewOrder from "../new-order";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("unifies the actual Concierge and cart pages with one explicit-activation conversation and no checkout mutation", async () => {
  const previousThread = { id: "legacy-resolved-thread", state: "closed", subject: "checkout", orderId: null };
  const newThread = { id: "shared-thread", state: "assistant", subject: "general", orderId: null };
  const state = { thread: null as typeof newThread | null, messages: [] as Array<{ id: number; sender: string; body: string }> };
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, method, body });
    if (path === "/api/concierge/promoted") return json([]);
    if (path === "/api/orders/pickup-availability") return json({ locations: [{ locationId: 50, locationName: "Fixture", configured: true, immediateAvailable: true, slots: [] }] });
    if (path === "/api/shifts/active-csr-status") return json({ hasActiveShift: true, deliveryMode: "uber" });
    if (path === "/api/support-chat/customer/shared" && method === "GET") {
      if (fixture.sessionId === "customer-2-session") return json({ thread: null, messages: [], history: [] });
      return json({ ...state, history: state.thread ? [state.thread, previousThread] : [] });
    }
    if (path === "/api/support-chat/customer/shared?threadId=legacy-resolved-thread") return json({ thread: previousThread, messages: [{ id: 99, sender: "customer", body: "Old checkout history" }], history: [state.thread, previousThread] });
    if (path === "/api/support-chat/customer/shared" && method === "POST") {
      state.thread = newThread;
      return json({ thread: state.thread });
    }
    if (path === "/api/support-chat/customer/shared-thread/messages/stream") {
      state.messages = [...state.messages, { id: state.messages.length + 1, sender: "customer", body: String(body.body) }, { id: state.messages.length + 2, sender: "assistant", body: "Shared reply" }];
      return new Response(`event: conversation\ndata: ${JSON.stringify(state)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (path === "/api/support-chat/customer/shared-thread/handoff") {
      state.thread = { ...newThread, state: "queued" };
      return json({ thread: state.thread });
    }
    throw new Error("Unexpected fixture network call");
  }));

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const location = memoryLocation({ path: "/ai-concierge", record: true });
  const app = () => <QueryClientProvider client={client}><Router hook={location.hook}><Switch><Route path="/ai-concierge" component={AiConcierge} /><Route path="/cart" component={NewOrder} /></Switch></Router></QueryClientProvider>;
  const find = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const message = async (text: string) => {
    const input = find("input-chat") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => find("button-send").click());
  };
  try {
    await act(async () => root.render(app()));
    await vi.waitFor(() => expect(find("input-chat")).toBeTruthy());
    expect(host.querySelectorAll('[data-testid="zappy-customer-chat"]')).toHaveLength(1);
    expect(host.textContent).not.toContain("Chat with Zappy");
    expect(calls.filter(call => call.path.includes("/support-chat/") && call.method === "POST")).toHaveLength(0);
    await message("Hello from Concierge");
    await vi.waitFor(() => expect(host.textContent).toContain("Shared reply"));
    expect(calls.filter(call => call.path === "/api/support-chat/customer/shared" && call.method === "POST")).toHaveLength(1);

    await act(async () => location.navigate("/cart"));
    await vi.waitFor(() => expect(find("zappy-cart-avatar")).toBeTruthy());
    expect(find("cart-left-column").contains(find("cart-summary-card"))).toBe(true);
    expect(find("cart-left-column").contains(find("zappy-customer-chat"))).toBe(true);
    expect(find("cart-left-column").contains(find("checkout-card"))).toBe(false);
    expect(find("cart-summary-card").compareDocumentPosition(find("zappy-customer-chat")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.textContent).toContain("Hello from Concierge");
    expect(host.querySelectorAll('[data-testid="zappy-customer-chat"]')).toHaveLength(1);
    expect(host.textContent).not.toContain("Chat with Zappy");
    await message("A cart question");
    await vi.waitFor(() => expect(host.textContent).toContain("A cart question"));
    expect(calls.filter(call => call.path === "/api/support-chat/customer/shared" && call.method === "POST")).toHaveLength(1);
    expect(calls.filter(call => call.path === "/api/support-chat/customer/shared-thread/messages/stream")).toHaveLength(2);

    const select = host.querySelector('select[aria-label="Recent conversations"]') as HTMLSelectElement;
    await act(async () => { select.value = previousThread.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await vi.waitFor(() => expect(host.textContent).toContain("Old checkout history"));
    expect(host.textContent).not.toContain("Hello from Concierge");
    const currentSelect = host.querySelector('select[aria-label="Recent conversations"]') as HTMLSelectElement;
    await act(async () => { currentSelect.value = ""; currentSelect.dispatchEvent(new Event("change", { bubbles: true })); });
    await vi.waitFor(() => expect(host.textContent).toContain("A cart question"));
    const handoff = [...host.querySelectorAll("button")].find(button => button.textContent === "Talk to a Customer Service Representative");
    await act(async () => handoff!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("Waiting for an active Customer Service Representative"));

    await act(async () => location.navigate("/ai-concierge"));
    await vi.waitFor(() => expect(host.textContent).toContain("Waiting for an active Customer Service Representative"));
    expect(host.textContent).toContain("A cart question");
    expect(calls.some(call => call.path === "/api/ai/chat" || call.path === "/api/orders" || call.path === "/api/cart/convert" || call.path === "/api/orders/checkout-quote")).toBe(false);
    expect(fixture.addItem).not.toHaveBeenCalled();
    expect(fixture.removeItem).not.toHaveBeenCalled();

    fixture.sessionId = "customer-2-session";
    await act(async () => root.render(app()));
    await vi.waitFor(() => expect(host.textContent).toContain("What can I help you with"));
    expect(host.textContent).not.toContain("A cart question");
  } finally {
    fixture.sessionId = "customer-1-session";
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
