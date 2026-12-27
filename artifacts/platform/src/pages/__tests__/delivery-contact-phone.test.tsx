// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getToken: vi.fn(async () => "synthetic-token"),
  user: { id: 1, clerkId: "synthetic-user", role: "user", contactPhone: "" },
  cart: [{ id: 12, name: "Synthetic Item", price: 10, quantity: 1 }],
  mutation: { mutate: vi.fn() },
}));
vi.mock("@clerk/react", () => ({ useAuth: () => ({ getToken: fixture.getToken, userId: "synthetic-user" }) }));
vi.mock("@/contexts/BrandContext", () => ({ useBrand: () => ({ brand: "alavont" }) }));
vi.mock("@/contexts/CartContext", () => ({ useCart: () => ({ cart: fixture.cart, coupon: null }) }));
vi.mock("@/hooks/usePushNotifications", () => ({ normalizeNotificationRole: () => "user", usePushNotifications: () => ({ notifyOrderPlaced: vi.fn() }) }));
vi.mock("@/components/StorefrontClosureNotice", () => ({ useStorefrontClosure: () => ({ data: null }) }));
vi.mock("@/components/zappy-support-chat", () => ({ CustomerSupportChat: () => null }));
vi.mock("@/components/CatalogNotice", () => ({ CatalogNotice: () => null }));
vi.mock("@/components/PayPalCheckoutButton", () => ({ PayPalCheckoutButton: () => null }));
vi.mock("@workspace/api-client-react", () => ({
  useGetCurrentUser: () => ({ data: fixture.user }),
  useListCatalogItems: () => ({ data: { items: [] } }),
  useGetCatalogItem: () => ({}),
  useCreateOrder: () => fixture.mutation,
  useAiUpsellSuggestions: () => fixture.mutation,
}));
import NewOrder from "../new-order";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals();
});

it("repairs delivery phone without leaving checkout and obtains a quote without creating an order", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
    if (path === "/api/orders/pickup-availability") return json({ locations: [{ locationId: 50, locationName: "Fixture", configured: true, immediateAvailable: true, slots: [] }] });
    if (path === "/api/shifts/active-csr-status") return json({ hasActiveShift: true, deliveryMode: "uber" });
    if (path === "/api/concierge/promoted") return json([]);
    if (path === "/api/users/me/phone") {
      const body = JSON.parse(String(init?.body));
      return body.contactPhone === "(916) 555-0123" ? json({ contactPhone: "+19165550123" }) : json({ message: "Enter a valid contact phone number." }, 422);
    }
    if (path === "/api/cart/convert") return json({ conversionToken: "conversion-test", confirmation: { acceptedAllSalesFinal: true, confirmedAt: new Date().toISOString(), legalDisclaimerText: "Final sale" }, pricingSnapshot: { subtotal: 10, tax: 0, total: 10, taxRate: 0 }, converted: { brandName: "Fixture", headline: "Review", items: [], paymentMethods: [{ id: "cash", label: "Cash" }] } });
    if (path === "/api/orders/delivery-quote") return json({ provider: "uber_direct", quoteId: "fixture-quote", fee: 5.99, feeCents: 599, currency: "USD" });
    if (path === "/api/orders/checkout-quote") return json({ error: "fixture deliberately stops before purchase" }, 422);
    throw new Error("Unexpected fixture network call");
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(createElement(QueryClientProvider, { client, children: createElement(NewOrder) })));
  const find = (id: string) => host!.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  await act(async () => find("delivery-method-delivery").click());
  await vi.waitFor(() => expect(find("input-delivery-phone")).toBeTruthy());
  const enter = async (id: string, text: string) => act(async () => {
    const input = find(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await enter("input-shipping", "200 Synthetic St, Fixture, CA 94105");
  await enter("input-delivery-phone", "not valid");
  await act(async () => find("button-uber-quote").click());
  await vi.waitFor(() => expect(find("text-uber-quote-error")?.textContent).toMatch(/valid contact phone/));
  expect(calls.filter(c => c.path === "/api/orders/delivery-quote")).toHaveLength(0);
  await enter("input-delivery-phone", "(916) 555-0123");
  await act(async () => find("button-uber-quote").click());
  await vi.waitFor(() => expect(find("uber-quote-summary")?.textContent).toContain("$5.99"));
  expect(calls.filter(c => c.path === "/api/users/me/phone").at(-1)?.body).toEqual({ contactPhone: "(916) 555-0123" });
  expect(calls.filter(c => c.path === "/api/orders/delivery-quote")).toHaveLength(1);
  expect(fixture.mutation.mutate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ deliveryMethod: "uber_direct" }) }));
  expect(calls.some(c => c.path === "/api/orders")).toBe(false);
});
