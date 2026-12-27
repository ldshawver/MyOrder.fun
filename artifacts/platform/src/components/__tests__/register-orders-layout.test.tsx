// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Link, Route, Switch } from "wouter";
import type { UserProfile } from "@workspace/api-client-react";
import Layout from "../layout";
import { BackToSpeedOrder, speedOrderEntry, useSpeedOrderEntry } from "../speed-order-navigation";

// Layout animation is unrelated to navigation and happy-dom cannot emulate WAAPI cancellation.
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: { div: ({ children, className }: { children?: ReactNode; className?: string }) => <div className={className}>{children}</div> },
}));

vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn() }),
  useAuth: () => ({ getToken: async () => "" }),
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

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function RegisterFixture({ role = "csr" }: { role?: string }) {
  const entry = useSpeedOrderEntry();
  const user = { role, firstName: "Test", lastName: "CSR" } as UserProfile;
  return <Layout user={user}>
    <Switch>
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
      <Route path="/orders"><h1>My Orders</h1></Route>
      <Route path="/catalog"><h1>Catalogue</h1></Route>
    </Switch>
  </Layout>;
}

async function clickText(text: string) {
  const anchor = [...container.querySelectorAll("a")].find(a => a.textContent?.trim() === text);
  expect(anchor).toBeDefined();
  await act(async () => anchor!.click());
}

function expectRegisterOrders() {
  expect(container.querySelector('main[aria-label="Register orders"]')?.classList.contains("h-dvh")).toBe(true);
  expect(container.querySelector("aside")).toBeNull();
  expect(container.querySelector("nav")).toBeNull();
  expect(container.querySelector("header")).toBeNull();
  expect(container.textContent).toContain("Back to Speed Order");
}

beforeEach(() => {
  window.history.replaceState(null, "", "/staff/speed-order");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("uses the register viewport for Orders and individual checks, including the way back", async () => {
  await act(async () => root.render(<RegisterFixture />));
  expect(container.querySelector('main[aria-label="Speed Order register"]')).not.toBeNull();
  await clickText("Register Orders");
  expect(window.location.pathname).toBe("/staff/orders");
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
});

it("retains navigation for normal staff Orders visits and after exiting register mode", async () => {
  window.history.replaceState(null, "", "/staff/orders");
  await act(async () => root.render(<RegisterFixture />));
  expect(container.querySelector("aside")).not.toBeNull();
  expect(container.textContent).not.toContain("Back to Speed Order");

  await act(async () => window.history.pushState(speedOrderEntry, "", "/staff/orders"));
  expectRegisterOrders();
  await clickText("Exit register");
  expect(window.location.pathname).toBe("/catalog");
  expect(container.querySelector("aside")).not.toBeNull();

  await act(async () => window.history.pushState(null, "", "/staff/orders"));
  expect(container.querySelector("aside")).not.toBeNull();
});

it("does not allow history state to select register layout for customer orders or unrelated pages", async () => {
  window.history.replaceState(speedOrderEntry, "", "/orders/123");
  await act(async () => root.render(<RegisterFixture role="user" />));
  expect(container.querySelector("aside")).not.toBeNull();
  expect(container.querySelector('main[aria-label="Register orders"]')).toBeNull();

  await act(async () => window.history.pushState(speedOrderEntry, "", "/catalog"));
  await act(async () => root.render(<RegisterFixture />));
  expect(container.querySelector("aside")).not.toBeNull();
});
