// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PayPalCheckoutButton } from "../PayPalCheckoutButton";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.querySelector('script[data-myorder-paypal-sdk="v6"]')?.remove();
  document.querySelector('script[data-myorder-apple-pay="v1"]')?.remove();
  delete window.paypal;
  delete window.ApplePaySession;
  delete window.google;
  document.querySelector('script[data-myorder-google-pay="v1"]')?.remove();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

async function renderButton() {
  await act(async () => {
    root.render(<PayPalCheckoutButton getToken={async () => "test-token"} onCaptured={() => undefined} />);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

describe("PayPal Wallet checkout", () => {
  it("shows a configuration message and no payment action when disabled", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: false, mode: "disabled" }) });
    vi.stubGlobal("fetch", fetchMock);
    await renderButton();
    expect(host.textContent).toContain("live payment configuration is incomplete");
    expect(host.querySelector("paypal-button")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/payments/config", expect.objectContaining({ cache: "no-store" }));
  });

  it("renders the official v6 Wallet element only when the SDK reports eligibility", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: true, mode: "live", clientId: "public-test-client", currency: "USD" }) }));
    const findEligibleMethods = vi.fn().mockResolvedValue({ isEligible: () => true });
    const createPayPalOneTimePaymentSession = vi.fn().mockReturnValue({ start: vi.fn() });
    window.paypal = { createInstance: vi.fn().mockResolvedValue({ findEligibleMethods, createPayPalOneTimePaymentSession }) };
    await renderButton();
    expect(window.paypal.createInstance).toHaveBeenCalledWith({ clientId: "public-test-client", components: ["paypal-payments", "venmo-payments", "card-fields", "applepay-payments", "googlepay-payments"], pageType: "checkout" });
    expect(findEligibleMethods).toHaveBeenCalledWith({ currencyCode: "USD", countryCode: "US" });
    expect(host.querySelector("paypal-button[type=pay]")).not.toBeNull();
    expect(createPayPalOneTimePaymentSession).toHaveBeenCalledTimes(1);
  });

  it("shows an unavailable state when the SDK says Wallet is ineligible", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: true, mode: "live", clientId: "public-test-client" }) }));
    window.paypal = { createInstance: vi.fn().mockResolvedValue({ findEligibleMethods: async () => ({ isEligible: () => false }), createPayPalOneTimePaymentSession: vi.fn() }) };
    await renderButton();
    expect(host.querySelector("paypal-button")).toBeNull();
    expect(document.querySelector('script[data-myorder-apple-pay="v1"]')).toBeNull();
    expect(host.textContent).toContain("PayPal Wallet is unavailable");
    expect(host.textContent).toContain("Venmo: not available in this browser");
    expect(host.textContent).toContain("Debit card: not enabled for this PayPal account");
    expect(host.textContent).toContain("Credit card: not enabled for this PayPal account");
    expect(host.textContent).toContain("Apple Pay: not enabled for this store's PayPal account");
    expect(host.textContent).toContain("Google Pay: not available for this browser or PayPal account");
    expect(host.textContent).toContain("Cash App: not available through this PayPal account");
  });

  it("keeps Apple Pay hidden when PayPal is eligible but the device cannot make payments", async () => {
    class UnavailableApplePaySession { static canMakePayments = () => false; }
    Object.assign(window, { ApplePaySession: UnavailableApplePaySession });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ enabled: true, mode: "live", clientId: "public-test-client", currency: "USD" }) }));
    window.paypal = { createInstance: vi.fn().mockResolvedValue({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "applepay" }),
      createPayPalOneTimePaymentSession: vi.fn(),
      createApplePayOneTimePaymentSession: vi.fn(),
    }) };
    await act(async () => {
      root.render(<PayPalCheckoutButton eligibilityAmount={10} getToken={async () => "test-token"} onCaptured={() => undefined} />);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(host.querySelector("apple-pay-button")).toBeNull();
    expect(window.paypal.createInstance).toHaveBeenCalledTimes(1);
  });

  it("passes the server-created PayPal order to v6 and captures only after onApprove", async () => {
    const onCaptured = vi.fn();
    const start = vi.fn(async (_options, order: Promise<{ orderId: string }>) => {
      expect(await order).toEqual({ orderId: "PROVIDER-43" });
    });
    let onApprove: ((data: { orderId: string }) => Promise<void>) | undefined;
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "paypal" }),
      createPayPalOneTimePaymentSession: (options: { onApprove(data: { orderId: string }): Promise<void> }) => { onApprove = options.onApprove; return { start }; },
    })) };
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD" }
        : url.endsWith("/capture") ? { status: "captured" } : { attemptId: 11, providerOrderId: "PROVIDER-43" },
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const script = document.createElement("script"); script.dataset.myorderPaypalSdk = "v6"; document.head.append(script);
    await act(async () => { root.render(<PayPalCheckoutButton orderId={43} getToken={async () => "test-token"} onCaptured={onCaptured} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { host.querySelector("paypal-button")?.dispatchEvent(new MouseEvent("click")); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(start).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/capture"))).toBe(false);
    await act(async () => { await onApprove?.({ orderId: "PROVIDER-43" }); });
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/capture"))).toBe(true);
    expect(onCaptured).toHaveBeenCalledWith(43);
  });

  it.each(["paypal", "venmo"])("uses only attempt-native routes, replays unchanged intent, and restarts after server cancellation (%s)", async method => {
    const prepareAttempt = vi.fn().mockResolvedValueOnce(12).mockResolvedValueOnce(13);
    const onAbandoned = vi.fn();
    const start = vi.fn(async (_options, order: Promise<{ orderId: string }>) => { await order; });
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (m: string) => m === method }),
      createPayPalOneTimePaymentSession: () => ({ start }),
      createVenmoOneTimePaymentSession: () => ({ start }),
    })) };
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "synthetic" }
        : url.endsWith("/cancel") ? { status: "cancelled" }
        : options?.method === "POST" ? { attemptId: 12, providerOrderId: "DIGITAL-12" } : { amount: "16.31", state: "prepared" }
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const render = async (intent: string) => act(async () => {
      root.render(<PayPalCheckoutButton checkoutIntent={intent} eligibilityAmount={16.31} prepareAttempt={prepareAttempt} getToken={async () => "test-token"} onCaptured={vi.fn()} onAbandoned={onAbandoned} />);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const click = async () => act(async () => { host.querySelector(method === "venmo" ? "venmo-button" : "paypal-button")?.dispatchEvent(new MouseEvent("click")); await new Promise(resolve => setTimeout(resolve, 0)); });
    await render("intent-a");
    await click();
    await click();
    expect(prepareAttempt).toHaveBeenCalledTimes(1);
    await render("intent-b");
    await click();
    expect(prepareAttempt).toHaveBeenCalledTimes(1);
    const cancel = [...host.querySelectorAll("button")].find(button => button.textContent === "Cancel previous unpaid checkout");
    expect(cancel).toBeDefined();
    await act(async () => { cancel?.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(onAbandoned).toHaveBeenCalledWith(12);
    await click();
    expect(prepareAttempt).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/orders/"))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/payments/paypal/attempts/12/cancel")).toBe(true);
  });

  it.each([false, true])("renders hosted SDK v6 card fields and creates a provider order only when the buyer submits them (digital=%s)", async digital => {
    const onCaptured = vi.fn();
    const createCardFieldsComponent = vi.fn<(input: { type: "number" | "expiry" | "cvv" }) => HTMLElement>(() => document.createElement("iframe"));
    const submit = vi.fn(async (providerOrderId: string) => ({ state: "succeeded" as const, data: { orderId: providerOrderId } }));
    const cardSession = { createCardFieldsComponent, submit };
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "advanced_cards" }),
      createPayPalOneTimePaymentSession: () => ({ start: async () => {} }),
      createCardFieldsOneTimePaymentSession: () => cardSession,
    })) };
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD" }
        : url === "/api/payments/paypal/attempts/43" && options?.method !== "POST" ? { amount: "1.09", state: "prepared", currency: "USD" }
        : url.endsWith("/capture") ? { status: "captured", orderId: 43 } : { attemptId: 21, providerOrderId: "CARD-ORDER-43" },
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const script = document.createElement("script"); script.dataset.myorderPaypalSdk = "v6"; document.head.append(script);
    await act(async () => { root.render(<PayPalCheckoutButton {...(digital ? { prepareAttempt: async () => 43, checkoutIntent: "stable", eligibilityAmount: 1.09 } : { orderId: 43 })} getToken={async () => "test-token"} onCaptured={onCaptured} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('[data-testid="paypal-card-fields"]')).not.toBeNull();
    expect(createCardFieldsComponent).toHaveBeenCalledTimes(3);
    expect(createCardFieldsComponent.mock.calls.map(call => call[0].type)).toEqual(["number", "expiry", "cvv"]);
    for (const field of ["number", "expiry", "cvv"]) {
      const container = host.querySelector<HTMLElement>(`[data-testid="paypal-card-${field}"]`);
      expect(container?.style.height).toBe("48px");
      expect(container?.style.width).toBe("100%");
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/payments/paypal/orders/43"))).toBe(false);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="paypal-card-submit"]')?.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(submit).toHaveBeenCalledWith("CARD-ORDER-43");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/capture"))).toBe(true);
    expect(onCaptured).toHaveBeenCalledWith(43);
    if (digital) expect(fetchMock.mock.calls.some(([url]) => url.includes("/orders/"))).toBe(false);
  });

  it("shows a confirmed card decline and requires explicit cancellation before restart", async () => {
    const onCaptured = vi.fn();
    const onAbandoned = vi.fn();
    const prepareAttempt = vi.fn(async () => 43);
    const submit = vi.fn(async (providerOrderId: string) => ({ state: "succeeded" as const, data: { orderId: providerOrderId } }));
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "advanced_cards" }),
      createPayPalOneTimePaymentSession: () => ({ start: async () => {} }),
      createCardFieldsOneTimePaymentSession: () => ({ createCardFieldsComponent: () => document.createElement("iframe"), submit }),
    })) };
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD" }
      : url.endsWith("/capture") ? { error: "PAYMENT_DECLINED_RESTART" }
      : url.endsWith("/cancel") ? { status: "cancelled" }
      : url === "/api/payments/paypal/attempts/43" && options?.method !== "POST" ? { amount: "1.09", state: "prepared", currency: "USD" }
      : { attemptId: 43, providerOrderId: "CARD-ORDER-43" },
    ), { status: url.endsWith("/capture") ? 409 : 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const script = document.createElement("script"); script.dataset.myorderPaypalSdk = "v6"; document.head.append(script);
    await act(async () => { root.render(<PayPalCheckoutButton prepareAttempt={prepareAttempt} checkoutIntent="stable" eligibilityAmount={1.09} getToken={async () => "test-token"} onCaptured={onCaptured} onAbandoned={onAbandoned} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="paypal-card-submit"]')?.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.textContent).toContain("Payment was declined. Cancel the previous unpaid checkout");
    expect(onCaptured).not.toHaveBeenCalled();
    expect(onAbandoned).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/cancel"))).toBe(false);
    const cancel = [...host.querySelectorAll("button")].find(button => button.textContent === "Cancel previous unpaid checkout");
    await act(async () => { cancel?.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(onAbandoned).toHaveBeenCalledWith(43);
    expect(prepareAttempt).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("uses the authoritative order amount for the eligible Apple Pay sheet and captures through MyOrder (digital=%s)", async digital => {
    let authorize: ((event: { payment: { token: unknown; billingContact: unknown } }) => Promise<void>) | null = null;
    const appleRequest: { current?: Record<string, unknown> } = {};
    let began = 0;
    let inClickGesture = false;
    let constructedDuringGesture = false;
    class NativeApplePaySession {
      static latest: NativeApplePaySession | undefined;
      static STATUS_SUCCESS = 1;
      static STATUS_FAILURE = 0;
      static canMakePayments = () => true;
      onvalidatemerchant: ((event: { validationURL: string }) => void) | null = null;
      onpaymentauthorized: typeof authorize = null;
      oncancel: (() => void) | null = null;
      constructor(_version: number, request: Record<string, unknown>) { constructedDuringGesture = inClickGesture; appleRequest.current = request; NativeApplePaySession.latest = this; }
      begin() { began++ ; }
      abort() {}
      completeMerchantValidation() {}
      completePayment() {}
    }
    Object.assign(window, { ApplePaySession: NativeApplePaySession });
    const appleSession = {
      config: async () => ({ merchantCapabilities: ["supports3DS"], supportedNetworks: ["visa"] }),
      validateMerchant: async () => ({ merchantSession: {} }),
      confirmOrder: vi.fn(async () => ({ status: "APPROVED" })),
    };
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "applepay" }),
      createPayPalOneTimePaymentSession: () => ({ start: async () => {}, hasReturned: () => false }),
      createApplePayOneTimePaymentSession: async () => appleSession,
    })) };
    const onCaptured = vi.fn();
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD", countryCode: "US" }
        : url === "/api/orders/43" ? { remainingTenderAmount: 1.09, total: 1.09 }
          : url === "/api/payments/paypal/attempts/43" && options?.method !== "POST" ? { amount: "1.09", state: "prepared", currency: "USD" }
        : url.endsWith("/capture") ? { status: "captured", orderId: 43 } : { attemptId: 11, providerOrderId: "PROVIDER-APPLE-43" },
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const sdkScript = document.createElement("script"); sdkScript.dataset.myorderPaypalSdk = "v6"; document.head.append(sdkScript);
    await act(async () => { root.render(<PayPalCheckoutButton {...(digital ? { prepareAttempt: async () => 43, checkoutIntent: "stable", eligibilityAmount: 1.09 } : { orderId: 43 })} getToken={async () => "test-token"} onCaptured={onCaptured} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => {
      inClickGesture = true;
      host.querySelector('apple-pay-button[aria-label="Pay with Apple Pay"]')?.dispatchEvent(new MouseEvent("click"));
      inClickGesture = false;
      host.querySelector('apple-pay-button[aria-label="Pay with Apple Pay"]')?.dispatchEvent(new MouseEvent("click"));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(constructedDuringGesture).toBe(true);
    expect(began).toBe(1);
    expect((appleRequest.current?.total as { amount?: string }).amount).toBe("1.09");
    authorize = NativeApplePaySession.latest?.onpaymentauthorized ?? null;
    expect(authorize).toBeTypeOf("function");
    await act(async () => {
      await authorize?.({ payment: { token: { paymentData: "test-token" }, billingContact: {} } });
    });
    expect(appleSession.confirmOrder).toHaveBeenCalledWith(expect.objectContaining({ orderId: "PROVIDER-APPLE-43" }));
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/capture"))).toBe(true);
    expect(onCaptured).toHaveBeenCalledWith(43);
    if (digital) expect(fetchMock.mock.calls.some(([url]) => url.includes("/orders/"))).toBe(false);
  });

  it("uses the provider-verified cancellation endpoint for an opened PayPal Wallet order", async () => {
    let onCancel: (() => void) | undefined;
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "paypal" }),
      createPayPalOneTimePaymentSession: (options: { onCancel(): void }) => { onCancel = options.onCancel; return { start: async (_options: unknown, order: Promise<unknown>) => { await order; } }; },
    })) };
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD" }
        : url.endsWith("/cancel") ? { status: "cancelled", replayed: false }
          : { attemptId: 12, providerOrderId: "PROVIDER-CANCEL-43" },
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const script = document.createElement("script"); script.dataset.myorderPaypalSdk = "v6"; document.head.append(script);
    await act(async () => { root.render(<PayPalCheckoutButton orderId={43} getToken={async () => "test-token"} onCaptured={() => undefined} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { host.querySelector("paypal-button")?.dispatchEvent(new MouseEvent("click")); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { onCancel?.(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/payments/paypal/orders/43/cancel")).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/orders/43/status")).toBe(false);
  });

  it.each([false, true])("confirms eligible Google Pay through PayPal v6 before calling the MyOrder capture endpoint (digital=%s)", async digital => {
    let authorize: ((data: { paymentMethodData: unknown }) => Promise<{ transactionState: string }>) | undefined;
    const loadPaymentData = vi.fn(async () => { await authorize?.({ paymentMethodData: { token: "google-test-token" } }); });
    class PaymentsClient {
      constructor(options: { paymentDataCallbacks: { onPaymentAuthorized(data: { paymentMethodData: unknown }): Promise<{ transactionState: string }> } }) { authorize = options.paymentDataCallbacks.onPaymentAuthorized; }
      isReadyToPay = async () => ({ result: true });
      createButton = (options: { onClick(): void }) => { const button = document.createElement("button"); button.addEventListener("click", options.onClick); return button; };
      loadPaymentData = loadPaymentData;
    }
    Object.assign(window, { google: { payments: { api: { PaymentsClient } } } });
    const googleSession = {
      formatConfigForPaymentRequest: vi.fn(() => ({ allowedPaymentMethods: [], apiVersion: 2, apiVersionMinor: 0, countryCode: "US" })),
      confirmOrder: vi.fn(async () => ({ status: "APPROVED" })),
    };
    window.paypal = { createInstance: vi.fn(async () => ({
      findEligibleMethods: async () => ({ isEligible: (method: string) => method === "googlepay", getDetails: () => ({ config: { provider: "paypal" } }) }),
      createPayPalOneTimePaymentSession: () => ({ start: async () => {}, hasReturned: () => false }),
      createGooglePayOneTimePaymentSession: () => googleSession,
    })) };
    const onCaptured = vi.fn();
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => new Response(JSON.stringify(
      url === "/api/payments/config" ? { enabled: true, mode: "sandbox", clientId: "public-client", currency: "USD", countryCode: "US" }
        : url === "/api/orders/43" ? { remainingTenderAmount: 1.09, total: 1.09 }
          : url === "/api/payments/paypal/attempts/43" && options?.method !== "POST" ? { amount: "1.09", state: "prepared", currency: "USD" }
        : url.endsWith("/capture") ? { status: "captured", orderId: 43 } : { attemptId: 11, providerOrderId: "PROVIDER-GOOGLE-43" },
    ), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const sdkScript = document.createElement("script"); sdkScript.dataset.myorderPaypalSdk = "v6"; document.head.append(sdkScript);
    const googleScript = document.createElement("script"); googleScript.dataset.myorderGooglePay = "v1"; document.head.append(googleScript);
    await act(async () => { root.render(<PayPalCheckoutButton {...(digital ? { prepareAttempt: async () => 43, checkoutIntent: "stable", eligibilityAmount: 1.09 } : { orderId: 43 })} getToken={async () => "test-token"} onCaptured={onCaptured} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { host.querySelector('button[aria-label="Pay with Google Pay"]')?.dispatchEvent(new MouseEvent("click")); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(googleSession.confirmOrder).toHaveBeenCalledWith({ orderId: "PROVIDER-GOOGLE-43", paymentMethodData: { token: "google-test-token" } });
    expect(loadPaymentData).toHaveBeenCalledWith(expect.objectContaining({ transactionInfo: expect.objectContaining({ totalPrice: "1.09", currencyCode: "USD" }) }));
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/capture"))).toBe(true);
    expect(onCaptured).toHaveBeenCalledWith(43);
    if (digital) expect(fetchMock.mock.calls.some(([url]) => url.includes("/orders/"))).toBe(false);
  });
});
