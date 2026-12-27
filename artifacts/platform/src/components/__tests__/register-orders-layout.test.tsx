// @vitest-environment happy-dom
import { act, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Link, Route, Switch } from "wouter";
import type { UserProfile } from "@workspace/api-client-react";
import Layout from "../layout";
import { BackToSpeedOrder, speedOrderEntry, useSpeedOrderEntry } from "../speed-order-navigation";
import { RegisterModeProvider, registerShiftQueryKey, type RegisterActivationRef } from "../register-mode";

// Layout animation is unrelated to navigation and happy-dom cannot emulate WAAPI cancellation.
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: { div: ({ children, className }: { children?: ReactNode; className?: string }) => <div className={className}>{children}</div> },
}));

const auth = vi.hoisted(() => ({ getToken: async () => "fixture-token", signOut: vi.fn() }));
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: auth.signOut }),
  useAuth: () => ({ getToken: auth.getToken }),
}));
vi.mock("@workspace/api-client-react", () => ({
  useListNotifications: () => ({ data: { unreadCount: 0 } }),
  getListNotificationsQueryKey: () => ["notifications"],
}));
vi.mock("@/hooks/usePushNotifications", () => ({
  normalizeNotificationRole: (role: string) => role,
  usePushNotifications: () => {},
}));
vi.mock("@/components/FloatingFeedbackButton", () => ({ FloatingFeedbackButton: () => null }));
vi.mock("@/hooks/useOrderEvents", () => ({ useOrderEvents: () => {} }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const shift = { id: 31, techId: 9, tenantId: 4, status: "active" };
const fetchShift = vi.fn();
let currentShift: unknown = shift;
let responseStatus = 200;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

function ShiftReceiptFixture() {
  const [receipt, setReceipt] = useState(false);
  return <><h1>Shift Info</h1><button onClick={() => setReceipt(true)}>Show completed receipt</button>{receipt && <p>Completed receipt</p>}</>;
}

function FixtureRoutes() {
  const entry = useSpeedOrderEntry();
  return <Switch>
    <Route path="/staff/speed-order">
      <Link href="/staff/orders" state={speedOrderEntry}>Register Orders</Link>
    </Route>
    <Route path="/staff/orders">
      <h1>Orders</h1>
      <BackToSpeedOrder />
      <Link href="/orders/123" state={entry}>Order #123</Link>
      <Link href="/catalog">Exit register</Link>
      <div data-testid="staff-chat-fixture">Chat</div>
    </Route>
    <Route path="/orders/:id">
      <h1>Order #123</h1>
      <Link href="/staff/orders" state={entry}>Back to Orders</Link>
      <BackToSpeedOrder />
    </Route>
    <Route path="/staff"><ShiftReceiptFixture /></Route>
    <Route path="/csr-settings"><h1>CSR Settings</h1></Route>
    <Route path="/orders"><h1>My Orders</h1></Route>
    <Route path="/catalog"><h1>Catalogue</h1><Link href="/staff/orders">Normal Orders</Link></Route>
  </Switch>;
}

function RegisterFixture({ role = "csr", owner = false, sessionId = "sess-fixture", clerkUserId = "clerk-fixture", status = "approved", active = true, tenantId = 4 }: {
  role?: string; owner?: boolean; sessionId?: string | null; clerkUserId?: string; status?: string; active?: boolean; tenantId?: number;
}) {
  const activation = useRef<RegisterActivationRef["current"]>(null);
  const user = { id: 9, clerkId: "clerk-fixture", role, firstName: "Test", lastName: "CSR", tenantId, status, isConfiguredOwner: owner, isActive: active } as UserProfile;
  return <RegisterModeProvider user={user} sessionId={sessionId} clerkUserId={clerkUserId} orgId="org-fixture" getToken={auth.getToken} activation={activation}>
    <Layout user={user}><FixtureRoutes /></Layout>
  </RegisterModeProvider>;
}

async function render(props: Parameters<typeof RegisterFixture>[0] = {}) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><RegisterFixture {...props} /></QueryClientProvider>));
}

async function waitFor(check: () => void) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { check(); return; } catch { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
  }
  check();
}

async function clickText(text: string) {
  const anchor = [...container.querySelectorAll("a")].find(a => a.textContent?.trim() === text);
  expect(anchor).toBeDefined();
  await act(async () => anchor!.click());
}

function expectRegisterOrders(automatic = true) {
  expect(container.querySelector('main[aria-label="Register orders"]')).not.toBeNull();
  expect(container.querySelector("aside")).toBeNull();
  expect(container.querySelector("header")).toBeNull();
  const navigation = Array.from(container.querySelectorAll("nav"));
  expect(navigation.map(nav => nav.getAttribute("aria-label"))).toEqual(automatic ? ["Register navigation"] : []);
  expect(container.textContent).toContain("Back to Speed Order");
}

function expectNormal() {
  expect(container.querySelector("aside")).not.toBeNull();
  expect(container.querySelector('nav[aria-label="Register navigation"]')).toBeNull();
}

async function refreshShift() {
  await act(async () => { await queryClient.invalidateQueries({ queryKey: registerShiftQueryKey }); });
}

beforeEach(() => {
  window.history.replaceState(null, "", "/catalog");
  currentShift = shift;
  responseStatus = 200;
  fetchShift.mockReset();
  fetchShift.mockImplementation(async () => new Response(JSON.stringify({ shift: currentShift }), { status: responseStatus }));
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === "/api/shifts/current" ? fetchShift(input, init) : Promise.resolve(new Response(JSON.stringify({ activeShift: null, hasActiveShift: false, activeCsr: null, queueCounts: { defaultQueue: 0 } }), { status: 200 })));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("routes a signed-in approved CSR to Orders on authoritative active shift, and keeps register navigation on details", async () => {
  await render();
  await waitFor(() => expect(window.location.pathname).toBe("/staff/orders"));
  expect(fetchShift).toHaveBeenCalledWith("/api/shifts/current", expect.objectContaining({ cache: "no-store", headers: { Authorization: "Bearer fixture-token" } }));
  expectRegisterOrders();
  expect(container.querySelector('[data-testid="staff-chat-fixture"]')).not.toBeNull();
  await clickText("Order #123");
  expect(window.location.pathname).toBe("/orders/123");
  expectRegisterOrders();
  await clickText("Back to Orders");
  expect(window.location.pathname).toBe("/staff/orders");
  expectRegisterOrders();
  await clickText("Back to Speed Order");
  expect(container.querySelector('main[aria-label="Speed Order register"]')).not.toBeNull();
  await clickText("Register Orders");
  expectRegisterOrders();
  await clickText("Exit register");
  expect(window.location.pathname).toBe("/catalog");
  expectNormal();
  // Polling an unchanged shift must not send the CSR back to Orders when
  // they've deliberately navigated elsewhere.
  await refreshShift();
  expect(window.location.pathname).toBe("/catalog");
  await clickText("Normal Orders");
  expectRegisterOrders();
});

it("starts register mode after a verified clock-in and restores the traditional shell after clock-out without losing receipt state", async () => {
  window.history.replaceState(null, "", "/staff");
  currentShift = null;
  await render();
  await waitFor(() => expect(fetchShift).toHaveBeenCalled());
  expectNormal();
  currentShift = shift;
  await refreshShift(); // same invalidation issued after successful clock-in
  await waitFor(() => expect(window.location.pathname).toBe("/staff/orders"));
  expectRegisterOrders();
  await clickText("Shift Info");
  expect(container.querySelector('main[aria-label="Shift register"]')).not.toBeNull();
  await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Show completed receipt")!.click());
  expect(container.textContent).toContain("Completed receipt");
  currentShift = null;
  await refreshShift(); // same invalidation issued after successful clock-out
  await waitFor(expectNormal);
  expect(window.location.pathname).toBe("/staff");
  expect(container.textContent).toContain("Completed receipt");
  expect(container.textContent).not.toContain("Back to Speed Order");
  // Starting a new shift in the same sign-in is a new activation.
  currentShift = { ...shift, id: 32 };
  await refreshShift();
  await waitFor(() => expect(window.location.pathname).toBe("/staff/orders"));
  expectRegisterOrders();
});

it("does not treat a stale history entry as an active CSR shift, including on Speed Order", async () => {
  currentShift = null;
  window.history.replaceState(speedOrderEntry, "", "/staff/orders");
  await render();
  await waitFor(() => expect(fetchShift).toHaveBeenCalled());
  expectNormal();
  expect(container.textContent).not.toContain("Back to Speed Order");
  await act(async () => window.history.pushState(speedOrderEntry, "", "/staff/speed-order"));
  expectNormal();
});

it("fails closed for denied, malformed, wrong operator or wrong tenant shift responses", async () => {
  responseStatus = 403;
  await render();
  await waitFor(() => expect(queryClient.getQueryCache().findAll({ queryKey: registerShiftQueryKey })[0]?.state.status).toBe("error"));
  expect(window.location.pathname).toBe("/catalog");
  expectNormal();
  responseStatus = 200;
  for (const invalid of [{ ...shift, techId: 10 }, { ...shift, tenantId: 999 }, { ...shift, status: "closed" }, undefined]) {
    currentShift = invalid;
    await refreshShift();
    await waitFor(() => expect(queryClient.getQueryCache().findAll({ queryKey: registerShiftQueryKey })[0]?.state.status).toBe("error"));
    expectNormal();
    expect(window.location.pathname).toBe("/catalog");
  }
});

it("restores the normal shell when verification is lost and does not redirect again if the same shift recovers", async () => {
  await render();
  await waitFor(() => expect(window.location.pathname).toBe("/staff/orders"));
  expectRegisterOrders();
  responseStatus = 503;
  await refreshShift();
  await waitFor(expectNormal);
  await clickText("Exit register");
  responseStatus = 200;
  await refreshShift();
  expect(window.location.pathname).toBe("/catalog");
  expectNormal();
});

it("does not activate a different signed-in session from stale cache data or mismatched auth", async () => {
  await render();
  await waitFor(() => expect(window.location.pathname).toBe("/staff/orders"));
  expectRegisterOrders();
  currentShift = null;
  await render({ sessionId: "sess-other" });
  await waitFor(expectNormal);
  await render({ clerkUserId: "different-clerk" });
  expectNormal();
  await render({ sessionId: null });
  expectNormal();
});

it("preserves the normal login landing for owner, admin, supervisor, unapproved, inactive and customer profiles", async () => {
  for (const props of [{ role: "admin" }, { role: "supervisor" }, { role: "csr", owner: true }, { role: "csr", status: "pending" }, { role: "csr", active: false }, { role: "user" }]) {
    await render(props);
    expect(window.location.pathname).toBe("/catalog");
    expectNormal();
  }
  expect(fetchShift).not.toHaveBeenCalled();
});

it("keeps the existing admin manual register option without changing normal visits or customer orders", async () => {
  window.history.replaceState(null, "", "/staff/speed-order");
  await render({ role: "admin" });
  expect(container.querySelector('main[aria-label="Speed Order register"]')).not.toBeNull();
  await clickText("Register Orders");
  expectRegisterOrders(false);
  await clickText("Order #123");
  expectRegisterOrders(false);
  await clickText("Back to Orders");
  expectRegisterOrders(false);
  await clickText("Exit register");
  expectNormal();
  await clickText("Normal Orders");
  expectNormal();
  await act(async () => window.history.pushState(speedOrderEntry, "", "/orders/123"));
  await render({ role: "user" });
  expectNormal();
  expect(fetchShift).not.toHaveBeenCalled();
});

function navigationLink(navLabel: string, href: string) {
  const nav = container.querySelector(`nav[aria-label="${navLabel}"]`);
  expect(nav).not.toBeNull();
  const links = nav!.querySelectorAll<HTMLAnchorElement>(`a[href="${href}"]`);
  expect(links.length).toBeLessThanOrEqual(1);
  return links[0];
}

async function openMobileMenu() {
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Open navigation menu"]')!.click());
}

it("exposes Order Status in member desktop navigation, mobile tabs, and mobile menu and opens the customer route", async () => {
  await render({ role: "user" });
  for (const surface of ["Desktop navigation", "Mobile navigation"]) {
    expect(navigationLink(surface, "/orders")?.textContent?.trim()).toBe("Order Status");
    expect(navigationLink(surface, "/staff/orders")).toBeUndefined();
  }
  await openMobileMenu();
  expect(navigationLink("Mobile navigation menu", "/orders")?.textContent?.trim()).toBe("Order Status");
  expect(navigationLink("Mobile navigation menu", "/staff/orders")).toBeUndefined();
  await act(async () => navigationLink("Mobile navigation menu", "/orders")!.click());
  expect(window.location.pathname).toBe("/orders");
  expect(container.textContent).toContain("My Orders");
  expect(container.querySelector('nav[aria-label="Mobile navigation menu"]')).toBeNull();
  expect(navigationLink("Desktop navigation", "/orders")?.getAttribute("aria-current")).toBe("page");
  expect(navigationLink("Mobile navigation", "/orders")?.getAttribute("aria-current")).toBe("page");
  await act(async () => window.history.pushState(null, "", "/catalog"));
  await act(async () => navigationLink("Mobile navigation", "/orders")!.click());
  expect(window.location.pathname).toBe("/orders");
});

it("puts one operational Orders link in primary navigation for staff and the configured owner; never a customer route", async () => {
  currentShift = null;
  for (const props of [{ role: "global_admin", owner: true }, { role: "admin" }, { role: "supervisor" }, { role: "csr" }, { role: "qsr" }]) {
    await render(props);
    expectNormal();
    for (const surface of ["Desktop navigation", "Mobile navigation"]) {
      expect(navigationLink(surface, "/staff/orders")?.textContent?.trim()).toBe("Orders");
      expect(navigationLink(surface, "/orders")).toBeUndefined();
    }
    await openMobileMenu();
    expect(navigationLink("Mobile navigation menu", "/staff/orders")?.textContent?.trim()).toBe("Orders");
    expect(navigationLink("Mobile navigation menu", "/orders")).toBeUndefined();
    await act(async () => navigationLink("Mobile navigation menu", "/staff/orders")!.click());
    expect(window.location.pathname).toBe("/staff/orders");
    expect(navigationLink("Desktop navigation", "/staff/orders")?.getAttribute("aria-current")).toBe("page");
    await act(async () => window.history.pushState(null, "", "/orders/123"));
    expect(navigationLink("Desktop navigation", "/staff/orders")?.getAttribute("aria-current")).toBe("page");
    await act(async () => window.history.pushState(null, "", "/catalog"));
  }
});

it("does not advertise either order route for pending, inactive, unassigned or unknown accounts", async () => {
  for (const props of [
    { role: "user", status: "pending" }, { role: "user", active: false }, { role: "user", tenantId: 0 },
    { role: "admin", status: "rejected" }, { role: "csr", active: false }, { role: "global_admin", owner: true, tenantId: 0 },
    { role: "unknown" },
  ]) {
    await render(props);
    expectNormal();
    await openMobileMenu();
    for (const surface of ["Desktop navigation", "Mobile navigation", "Mobile navigation menu"]) {
      expect(navigationLink(surface, "/orders")).toBeUndefined();
      expect(navigationLink(surface, "/staff/orders")).toBeUndefined();
    }
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close navigation menu"]')!.click());
  }
});
