// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Order } from "@workspace/api-client-react";
import { afterEach, expect, it, vi } from "vitest";
import { CloseForPaymentReview, PaymentReviewStatus } from "./CloseForPaymentReview";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement;
const order = { id: 42, updatedAt: "2026-12-01T20:00:00.000Z" } as Order;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); vi.unstubAllGlobals(); });
async function render() {
  const onSaved = vi.fn(async () => {});
  const request = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", request);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(CloseForPaymentReview, { order, getToken: async () => "token", onSaved })));
  return { onSaved, request, button: host.querySelector("button")!, reason: host.querySelector('input[type="text"],input:not([type])')!, checkbox: host.querySelector<HTMLInputElement>('input[type="checkbox"]')! };
}
async function enterReason(input: Element) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Review pending payment");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
it("requires a reason and explicit acknowledgement, sends only closure metadata", async () => {
  const { request, onSaved, button, reason, checkbox } = await render();
  expect(request).not.toHaveBeenCalled(); expect(button.disabled).toBe(true);
  await enterReason(reason); expect(button.disabled).toBe(true);
  await act(async () => checkbox.click()); expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/admin/orders/42/close-payment-review"); expect(init.method).toBe("POST");
  expect(JSON.parse(init.body as string)).toEqual({ expectedUpdatedAt: order.updatedAt, reason: "Review pending payment", acknowledgeUnresolvedPayment: true });
  expect(onSaved).toHaveBeenCalledTimes(1);
});
it("shows a stale-order rejection without reporting a successful closure", async () => {
  const { request, onSaved, button, reason, checkbox } = await render();
  request.mockImplementation(async () => new Response(JSON.stringify({ error: "This order changed. Refresh it before closing for review" }), { status: 409 }));
  await enterReason(reason); await act(async () => checkbox.click()); await act(async () => button.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("This order changed");
  expect(onSaved).not.toHaveBeenCalled(); expect(button.disabled).toBe(false);
});

it("checks a review-closed payment without sending a new checkout or capture", async () => {
  const request = vi.fn(async () => new Response(JSON.stringify({ providerState: "COMPLETED", localState: "closed_for_payment_review", recovered: false }), { status: 200 }));
  vi.stubGlobal("fetch", request);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(PaymentReviewStatus, { order, getToken: async () => "token" })));
  expect(request).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/admin/payments/paypal/orders/42/reconciliation");
  expect(init.method).toBeUndefined();
  expect(host.textContent).toContain("PayPal: COMPLETED");
  expect(host.textContent).toContain("no settlement was recorded");
});

it("requires explicit pickup confirmation before an eligible paid review can complete", async () => {
  const request = vi.fn(async () => new Response(JSON.stringify({ replayed: false }), { status: 200 }));
  vi.stubGlobal("fetch", request);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(PaymentReviewStatus, { order: { ...order, paymentStatus: "paid" } as Order, getToken: async () => "token" })));
  const reason = host.querySelector('input[type="text"],input:not([type])')!;
  await enterReason(reason);
  const action = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Confirm pickup"))!;
  expect(action.disabled).toBe(true);
  const pickup = host.querySelector<HTMLInputElement>('fieldset[aria-label="Complete inventory review"] input[type="checkbox"]')!;
  await act(async () => pickup.click()); expect(action.disabled).toBe(false);
  await act(async () => action.click());
  const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/admin/payments/paypal/orders/42/complete-inventory-review");
  expect(JSON.parse(init.body as string)).toEqual({ pickupConfirmed: true, reason: "Review pending payment" });
});
