// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Link } from "wouter";
import type { OrderEvent } from "@/hooks/useOrderEvents";
import { BackToSpeedOrder, RegisterOrderAttention, speedOrderEntry, useOrderAttention } from "../speed-order-navigation";

const events = vi.hoisted(() => ({ receive: (_event: OrderEvent) => {} }));
vi.mock("@/hooks/useOrderEvents", () => ({
  useOrderEvents: (receive: (event: OrderEvent) => void) => { events.receive = receive; },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const assigned = (orderId: number): OrderEvent => ({
  type: "order.assigned", orderId, customerId: 4, assignedCsrUserId: 1,
  routeSource: "active_csr", customerName: "Customer", total: 5, itemCount: 1,
  routedAt: "2026-12-26T20:00:00Z", estimatedReadyAt: null, promisedMinutes: null,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  window.history.replaceState(null, "", "/staff/orders");
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("shows a return link only after a Speed Order navigation", async () => {
  await act(async () => root.render(<><Link href="/staff/orders" state={speedOrderEntry}>Open Orders</Link><BackToSpeedOrder /></>));
  expect(container.textContent).not.toContain("Back to Speed Order");
  await act(async () => container.querySelector("a")!.click());
  expect(container.querySelector('a[href="/staff/speed-order"]')?.textContent).toContain("Back to Speed Order");

  await act(async () => window.history.pushState(null, "", "/csr-settings"));
  expect(container.textContent).not.toContain("Back to Speed Order");
});

it("keeps each new order pending until the CSR views that specific order", async () => {
  function View() {
    const { unreadIds, markViewed } = useOrderAttention();
    return <><output>{unreadIds.join(",")}</output><button onClick={() => markViewed(10)}>View #10</button></>;
  }
  const render = (scope: string) => <RegisterOrderAttention key={scope} scope={scope}><View /></RegisterOrderAttention>;
  await act(async () => root.render(render("staff-fixture")));
  await act(async () => { events.receive(assigned(10)); events.receive(assigned(11)); events.receive(assigned(10)); });
  expect(container.querySelector("output")?.textContent).toBe("10,11");
  await act(async () => window.history.pushState(speedOrderEntry, "", "/staff/orders"));
  expect(container.querySelector("output")?.textContent).toBe("10,11");
  await act(async () => container.querySelector("button")!.click());
  await act(async () => events.receive(assigned(10)));
  expect(container.querySelector("output")?.textContent).toBe("11");
  await act(async () => root.render(render("other-session")));
  expect(container.querySelector("output")?.textContent).toBe("");
  await act(async () => root.render(render("staff-fixture")));
  expect(container.querySelector("output")?.textContent).toBe("11");
});
