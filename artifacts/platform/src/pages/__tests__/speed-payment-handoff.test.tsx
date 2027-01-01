// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import SpeedOrder from "../speed-order";
import PaymentHandoff from "../payment-handoff";

const fixture = vi.hoisted(() => ({ getToken: async () => "synthetic-token", sessionId: "synthetic-session", navigate: vi.fn() }));
vi.mock("@clerk/react", () => ({ useAuth: () => fixture }));
vi.mock("@/components/speed-order-navigation", () => ({ speedOrderEntry: {}, useOrderAttention: () => ({ unreadIds: [] }) }));
vi.mock("@/components/StorefrontClosureNotice", () => ({ useStorefrontClosure: () => ({ data: null }) }));
vi.mock("@/components/zappy-support-chat", () => ({ StaffSupportInbox: () => null }));
vi.mock("wouter", async importOriginal => ({ ...await importOriginal<typeof import("wouter")>(), useLocation: () => ["/", fixture.navigate] }));
vi.mock("@/components/PayPalCheckoutButton", () => ({ PayPalCheckoutButton: ({ onCaptured }: { onCaptured(id: number): void }) => <button onClick={() => onCaptured(501)}>Mock secure payment</button> }));

describe("member-owned Speed Order payment handoff", () => {
  afterEach(() => { vi.unstubAllGlobals(); fixture.navigate.mockReset(); });
  const pause = async (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  const click = async (host: HTMLElement, label: string) => {
    const button = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
    expect(button, label).toBeDefined(); expect(button?.disabled, label).toBe(false);
    await act(async () => button!.click()); await pause();
  };
  it("creates QR from the real Speed Order screen without creating or closing an order", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const writes: Array<{ path: string; body: unknown; member: string | null }> = [];
    let paid = false;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)), member: new Headers(init.headers).get("X-Speed-Order-Member-Id") });
      if (path === "/api/speed-order/top-twelve") return Response.json({ slots: [{ slot: 1, source: "rank", catalogItemId: 17, units: 1, name: "Test Product", price: 16.31, imageUrl: null }], canPin: false });
      if (path === "/api/speed-order/categories") return Response.json({ categories: [] });
      if (path.startsWith("/api/speed-order/members")) return Response.json({ members: [{ id: 21, name: "Test Member" }] });
      if (path === "/api/orders/pickup-availability") return Response.json({ locations: [{ locationId: 1, locationName: "Fixture pickup", configured: true, immediateAvailable: true, slots: [] }] });
      if (path === "/api/cart/convert") return Response.json({ conversionToken: "converted", checkoutConversionToken: "converted", confirmation: { acceptedAllSalesFinal: true, confirmedAt: "2026-12-27T12:00:00.000Z", legalDisclaimerText: "Fixture" }, converted: { items: [] } });
      if (path === "/api/checkout/quote") return Response.json({ merchandiseSubtotal: 16.31, customerTax: 0, deliveryFee: 0, tipAmount: 0, finalAmountDue: 16.31, tenderDue: 16.31, checkoutTaxQuoteToken: "synthetic-quote" });
      if (path === "/api/checkout/digital/prepare") return Response.json({ attemptId: 41 }, { status: 201 });
      if (path === "/api/speed-order/payment-attempts/41") return Response.json(paid ? { status: "paid", orderId: 501 } : { status: "awaiting_payment" });
      return Response.json({}, { status: 404 });
    }));
    const host = document.createElement("div");
    const root = createRoot(host), client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () => root.render(<QueryClientProvider client={client}><SpeedOrder /></QueryClientProvider>));
      await pause(300);
      await click(host, "Test Member");
      const product = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Test Product") && !button.textContent?.includes("Add"));
      expect(product).toBeDefined(); await act(async () => product!.click());
      await click(host, "Digital");
      await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await click(host, "Review server total");
      await click(host, "Create payment QR");
      expect(host.textContent).toContain("Awaiting customer payment");
      expect(host.querySelector('a[href*="/pay-attempt/41"]')).not.toBeNull();
      expect(writes.map(write => write.path)).toEqual(["/api/cart/convert", "/api/checkout/quote", "/api/checkout/digital/prepare"]);
      expect(writes.every(write => write.member === "21")).toBe(true);
      paid = true;
      await act(async () => { await client.invalidateQueries({ queryKey: ["speed-order", "synthetic-session", "payment", 41] }); });
      await pause();
      expect(host.textContent).toContain("Order #501");
      expect(host.textContent).toContain("Payment confirmed");
    } finally { await act(async () => root.unmount()); client.clear(); }
  });
  it("renders only the member's reviewed amount and requires explicit consent before secure payment UI", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let consented = false;
    const writes: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/consent")) { writes.push(JSON.parse(String(init?.body))); consented = true; return Response.json({ consented: true }); }
      return Response.json({ amount: "16.31", currency: "USD", state: "prepared", handoff: { consented, expiresAt: new Date(Date.now()+60000).toISOString(), terms: "All sales are final", items: [{ name: "Test Product", quantity: 1, unitPrice: 16.31 }], subtotal: 16.31, discount: 0, tax: 0, total: 16.31, pickup: null, orderId: null } });
    }));
    const host = document.createElement("div"), root = createRoot(host), client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await act(async () => root.render(<QueryClientProvider client={client}><PaymentHandoff attemptId={41} /></QueryClientProvider>));
      await pause();
      expect(host.textContent).toContain("$16.31");
      expect(host.textContent).not.toContain("Mock secure payment");
      expect([...host.querySelectorAll("button")].find(button => button.textContent === "Confirm and select payment")?.disabled).toBe(true);
      await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await click(host, "Confirm and select payment");
      expect(writes).toEqual([{ acceptedAllSalesFinal: true }]);
      await click(host, "Mock secure payment");
      expect(fixture.navigate).toHaveBeenCalledWith("/orders/501");
    } finally { await act(async () => root.unmount()); client.clear(); }
  });
});
