import { useCallback, useEffect, useRef, useState } from "react";

type Config = { enabled: boolean; mode: "disabled" | "sandbox" | "live"; clientId?: string; currency?: string; countryCode?: string };
type Eligible = { isEligible(method: string): boolean; getDetails?(method: string): { productCode?: string; countryCode?: string; config?: unknown } };
type PresentationMode = "auto";
type WalletSession = { start(options: { presentationMode: PresentationMode }, order: Promise<{ orderId: string }>): Promise<void>; hasReturned?(): boolean; resume?(): Promise<void> };
type Method = "paypal" | "paylater" | "venmo";
type WalletOrderInfo = { amount: string; currency: string; countryCode: string };
type CardFieldsResult = { state: "succeeded" | "canceled"; data?: { orderId?: string } };
type CardFieldsSession = {
  createCardFieldsComponent(options: { type: "number" | "expiry" | "cvv"; placeholder?: string; style?: { input?: { fontSize?: string } } }): HTMLElement;
  submit(orderId: string): Promise<CardFieldsResult>;
};
type ApplePaySessionApi = {
  config(): Promise<{ merchantCapabilities: string[]; supportedNetworks: string[] }>;
  validateMerchant(options: { validationUrl: string }): Promise<{ merchantSession: unknown }>;
  confirmOrder(options: { orderId: string; token: unknown; billingContact?: unknown; shippingContact?: unknown }): Promise<{ status?: string }>;
};
type ApplePaySetup = {
  session: ApplePaySessionApi;
  merchant: Awaited<ReturnType<ApplePaySessionApi["config"]>>;
  order: WalletOrderInfo;
};
type GooglePaySessionApi = {
  formatConfigForPaymentRequest(config: unknown): Record<string, unknown> & { allowedPaymentMethods: unknown[]; apiVersion: number; apiVersionMinor: number; countryCode: string };
  confirmOrder(options: { orderId: string; paymentMethodData: unknown }): Promise<{ status?: string }>;
};
type GooglePaymentsClient = {
  isReadyToPay(request: { allowedPaymentMethods: unknown[]; apiVersion: number; apiVersionMinor: number }): Promise<{ result?: boolean }>;
  createButton(options: { onClick(): void }): HTMLElement;
  loadPaymentData(request: Record<string, unknown>): Promise<void>;
};
type ApplePayPayment = { token: unknown; billingContact?: unknown; shippingContact?: unknown };
type ApplePaySessionInstance = {
  onvalidatemerchant: ((event: { validationURL: string }) => void) | null;
  onpaymentauthorized: ((event: { payment: ApplePayPayment }) => void) | null;
  oncancel: (() => void) | null;
  begin(): void;
  abort(): void;
  completeMerchantValidation(session: unknown): void;
  completePayment(result: { status: number }): void;
};
type ApplePaySessionConstructor = {
  new(version: number, request: Record<string, unknown>): ApplePaySessionInstance;
  canMakePayments(): boolean;
  STATUS_SUCCESS: number;
  STATUS_FAILURE: number;
};
type Sdk = {
  findEligibleMethods(options: { currencyCode: string; amount?: string; countryCode?: string }): Promise<Eligible>;
  createPayPalOneTimePaymentSession(options: { onApprove(data: { orderId: string }): Promise<void>; onCancel(): void; onError(error?: unknown): void }): WalletSession;
  createPayLaterOneTimePaymentSession?(options: { onApprove(data: { orderId: string }): Promise<void>; onCancel(): void; onError(error?: unknown): void }): WalletSession;
  createVenmoOneTimePaymentSession?(options: { onApprove(data: { orderId: string }): Promise<void>; onCancel(): void; onError(error?: unknown): void }): WalletSession;
  createCardFieldsOneTimePaymentSession?(): CardFieldsSession;
  createApplePayOneTimePaymentSession?(): Promise<ApplePaySessionApi>;
  createGooglePayOneTimePaymentSession?(): GooglePaySessionApi;
};
declare global {
  interface Window {
    paypal?: { createInstance(options: { clientId: string; components: string[]; pageType: "checkout" }): Promise<Sdk> };
    ApplePaySession?: ApplePaySessionConstructor;
    google?: { payments?: { api?: { PaymentsClient: new(options: { environment: "TEST" | "PRODUCTION"; paymentDataCallbacks: { onPaymentAuthorized(data: { paymentMethodData: unknown }): Promise<{ transactionState: "SUCCESS" | "ERROR"; error?: { message: string } }> } }) => GooglePaymentsClient } } };
  }
}

type Props = {
  /** Existing pending checkout order, such as a recovery/payment-status page. */
  orderId?: number;
  /** Called only after the buyer presses a provider-controlled payment action. */
  createOrder?: () => Promise<number>;
  /** New checkout boundary: persists a priced attempt but never an order. */
  prepareAttempt?: () => Promise<number>;
  /** Server-generated quote amount used only for provider eligibility messaging. */
  eligibilityAmount?: number;
  checkoutIntent?: string;
  getToken: () => Promise<string | null>;
  onCaptured: (orderId: number) => void;
  onAbandoned?: (orderId: number) => void;
  disabled?: boolean;
};

const idempotencyKey = (prefix: string) => `${prefix}:${crypto.randomUUID()}`;
const pendingKey = "myorder-paypal-v6-pending";

// Browser storage can be unavailable in private/restricted browsing. A storage
// exception must not interrupt provider approval or hide a successful capture.
function savePending(value: unknown) { try { sessionStorage.setItem(pendingKey, JSON.stringify(value)); } catch { /* in-memory attempt and server recovery remain available */ } }
function clearPending() { try { sessionStorage.removeItem(pendingKey); } catch { /* the server is authoritative */ } }
function readPending(): unknown { try { return JSON.parse(sessionStorage.getItem(pendingKey) ?? "null"); } catch { return null; } }

/**
 * PayPal JavaScript SDK v6 Wallet checkout.  The browser receives only the
 * publishable client ID.  Advanced Card Fields deliberately stay hidden until
 * the merchant's v6 eligibility and hosted-fields integration are confirmed.
 */
export function PayPalCheckoutButton({ orderId, createOrder, prepareAttempt, eligibilityAmount, checkoutIntent, getToken, onCaptured, onAbandoned, disabled = false }: Props) {
  const walletContainer = useRef<HTMLDivElement>(null);
  const internalOrderId = useRef<number | undefined>(orderId);
  const preparedIntent = useRef<string | undefined>(checkoutIntent);
  const latestIntent = useRef(checkoutIntent); latestIntent.current = checkoutIntent;
  const quotedAmountRef = useRef(eligibilityAmount); quotedAmountRef.current = eligibilityAmount;
  const prepareAttemptRef = useRef(prepareAttempt); prepareAttemptRef.current = prepareAttempt;
  const isDigital = Boolean(prepareAttempt);
  // The checkout page supplies callbacks inline. Keep their latest values in
  // refs so a normal parent re-render does not recreate PayPal's hosted card
  // iframes and erase the buyer's in-progress card entry.
  const getTokenRef = useRef(getToken); getTokenRef.current = getToken;
  const createOrderRef = useRef(createOrder); createOrderRef.current = createOrder;
  const onCapturedRef = useRef(onCaptured); onCapturedRef.current = onCaptured;
  const onAbandonedRef = useRef(onAbandoned); onAbandonedRef.current = onAbandoned;
  const sessions = useRef<Partial<Record<Method, WalletSession>>>({}); const attempt = useRef<{ id: number; providerOrderId: string; fundingSource?: "google_pay" } | undefined>(undefined);
  const busyRef = useRef(false);
  const applePay = useRef<ApplePaySetup | null>(null);
  const googlePay = useRef<{ session: GooglePaySessionApi; client: GooglePaymentsClient; config: ReturnType<GooglePaySessionApi["formatConfigForPaymentRequest"]> } | null>(null);
  const [walletEligible, setWalletEligible] = useState<boolean | null>(null);
  const [unresolvedCheckout, setUnresolvedCheckout] = useState(false);
  const [declinedRestart, setDeclinedRestart] = useState(false);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState<string | null>(null);

  const authHeaders = useCallback(async (): Promise<Record<string, string>> => { const token = await getTokenRef.current(); return token ? { Authorization: `Bearer ${token}` } : {}; }, []);
  const resolveInternalOrder = useCallback(async () => {
    if (internalOrderId.current) {
      if (isDigital && preparedIntent.current !== latestIntent.current) { setUnresolvedCheckout(true); throw new Error("Checkout changed; resolve the previous payment attempt first"); }
      return internalOrderId.current;
    }
    if (prepareAttemptRef.current) {
      const pending = readPending() as { orderId?: number; digital?: boolean } | null;
      if (pending?.digital && Number.isSafeInteger(pending.orderId)) {
        internalOrderId.current = pending.orderId;
        preparedIntent.current = undefined; setUnresolvedCheckout(true);
        throw new Error("Resolve your previous unpaid checkout before starting a new one");
      }
      const intent = latestIntent.current;
      const prepared = await prepareAttemptRef.current();
      internalOrderId.current = prepared; preparedIntent.current = intent;
      savePending({ orderId: prepared, digital: true });
      if (intent !== latestIntent.current) throw new Error("Checkout changed while being prepared");
      return prepared;
    }
    if (!createOrderRef.current) throw new Error("Checkout order is not ready");
    const created = await createOrderRef.current(); internalOrderId.current = created; return created;
  }, [isDigital]);
  const createProviderOrder = useCallback(async (fundingSource?: "google_pay") => {
    const checkoutOrderId = await resolveInternalOrder();
    if (attempt.current) {
      if (attempt.current.fundingSource !== fundingSource) { setUnresolvedCheckout(true); throw new Error("Resolve the current payment attempt before changing payment methods"); }
      return attempt.current;
    }
    if (isDigital) {
      const amountResponse = await fetch(`/api/payments/paypal/attempts/${checkoutOrderId}`, { headers: await authHeaders(), credentials: "same-origin", cache: "no-store" });
      const amount = await amountResponse.json() as { amount?: string | number; state?: string };
      if (!amountResponse.ok || !["prepared", "created"].includes(amount.state ?? "") || !Number.isFinite(quotedAmountRef.current) || Number(amount.amount).toFixed(2) !== Number(quotedAmountRef.current).toFixed(2)) throw new Error("Prepared amount does not match your reviewed checkout. No payment was submitted.");
    }
    if (isDigital && preparedIntent.current !== latestIntent.current) { setUnresolvedCheckout(true); throw new Error("Checkout changed before payment"); }
    const response = await fetch(isDigital ? `/api/payments/paypal/attempts/${checkoutOrderId}` : `/api/payments/paypal/orders/${checkoutOrderId}`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey(`paypal-create-${checkoutOrderId}${fundingSource ? "-google-pay" : ""}`), ...await authHeaders() }, body: JSON.stringify(fundingSource ? { fundingSource } : {}) });
    const body = await response.json() as { attemptId?: number; providerOrderId?: string; error?: string };
    if (!response.ok || !body.attemptId || !body.providerOrderId) {
      if (isDigital && body.error === "PAYMENT_DECLINED_RESTART") { setDeclinedRestart(true); setUnresolvedCheckout(true); }
      if (isDigital && body.error === "DIGITAL_PAYMENT_ALREADY_PENDING") {
        const activeResponse = await fetch("/api/payments/paypal/attempts/active", { headers: await authHeaders(), cache: "no-store" });
        const active = await activeResponse.json() as { attemptId?: number } | null;
        if (activeResponse.ok && active && Number.isSafeInteger(active.attemptId)) {
          internalOrderId.current = active.attemptId; attempt.current = undefined; preparedIntent.current = undefined;
          savePending({ orderId: active.attemptId, digital: true }); setUnresolvedCheckout(true);
        }
      }
      throw new Error(body.error ?? "Could not create PayPal order");
    }
    attempt.current = { id: body.attemptId, providerOrderId: body.providerOrderId, fundingSource };
    savePending({ orderId: checkoutOrderId, digital: isDigital, ...attempt.current });
    return attempt.current;
  }, [authHeaders, isDigital, resolveInternalOrder]);
  const capture = useCallback(async (providerOrderId: string) => {
    const current = attempt.current;
    // Capture the provider identity the buyer already approved, not a freshly
    // prepared cart. A changed cart cannot rewrite an in-flight payment.
    const checkoutOrderId = internalOrderId.current;
    if (!checkoutOrderId) throw new Error("Checkout identity missing");
    if (!current || current.providerOrderId !== providerOrderId) throw new Error("Payment attempt mismatch");
    const response = await fetch(isDigital ? `/api/payments/paypal/attempts/${checkoutOrderId}/capture` : `/api/payments/paypal/orders/${checkoutOrderId}/capture`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": `paypal-capture-${checkoutOrderId}-${providerOrderId}`, ...await authHeaders() }, body: JSON.stringify(isDigital ? {} : { attemptId: current.id }) });
    const body = await response.json() as { error?: string; orderId?: number };
    if (!response.ok) {
      if (isDigital && body.error === "PAYMENT_DECLINED_RESTART") { attempt.current = undefined; setDeclinedRestart(true); setUnresolvedCheckout(true); }
      throw new Error(body.error ?? "PayPal capture requires reconciliation");
    }
    const completedOrderId = isDigital ? body.orderId : checkoutOrderId;
    if (!Number.isSafeInteger(completedOrderId) || Number(completedOrderId) <= 0) throw new Error("PayPal capture did not return an order");
    clearPending();
    setMessage("PayPal payment captured and verified."); onCapturedRef.current(completedOrderId!);
  }, [authHeaders, isDigital]);
  const readWalletOrderInfo = useCallback(async (): Promise<WalletOrderInfo> => {
    const id = await resolveInternalOrder();
    const response = await fetch(isDigital ? `/api/payments/paypal/attempts/${id}` : `/api/orders/${id}`, { headers: await authHeaders(), credentials: "same-origin", cache: "no-store" });
    const order = await response.json() as { total?: number | string; remainingTenderAmount?: number | string; amount?: number | string; currency?: string };
    const amount = isDigital ? order.amount : order.remainingTenderAmount;
    if (!response.ok || amount == null || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || (isDigital && Number(amount).toFixed(2) !== Number(quotedAmountRef.current).toFixed(2))) throw new Error("Server order amount is unavailable or changed");
    return { amount: Number(amount).toFixed(2), currency: order.currency ?? "USD", countryCode: "US" };
  }, [authHeaders, isDigital, resolveInternalOrder]);
  const cancelAfterBuyerCancellation = useCallback(async () => {
    const checkoutOrderId = internalOrderId.current;
    const currentAttempt = attempt.current;
    if (!checkoutOrderId || (!isDigital && !currentAttempt)) {
      setMessage("Apple Pay was canceled. No payment was submitted.");
      return;
    }
    try {
      const response = await fetch(isDigital ? `/api/payments/paypal/attempts/${checkoutOrderId}/cancel` : `/api/payments/paypal/orders/${checkoutOrderId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `paypal-cancel-${checkoutOrderId}-${currentAttempt?.id ?? checkoutOrderId}`, ...await authHeaders() },
        body: JSON.stringify(isDigital ? {} : { attemptId: currentAttempt!.id }),
      });
      if (!response.ok) throw new Error("Provider-verified cancellation needs review");
      // The server verifies that PayPal still reports an uncaptured CREATED
      // order before atomically releasing the local reservation and credit.
      const abandonedOrderId = checkoutOrderId;
      internalOrderId.current = undefined; preparedIntent.current = undefined; attempt.current = undefined; clearPending(); setUnresolvedCheckout(false); setDeclinedRestart(false);
      onAbandonedRef.current?.(abandonedOrderId);
      setMessage("PayPal approval was canceled. Your cart is unchanged and no payment was captured.");
    } catch {
      // Do not discard a pending provider identity if local cancellation did
      // not complete. It remains recoverable and cannot be silently retried.
      setUnresolvedCheckout(true);
      setMessage("PayPal approval was canceled, but checkout recovery is still pending. Do not retry payment until the order status is confirmed.");
    }
  }, [authHeaders, isDigital]);
  const startApplePay = useCallback(() => {
    const setup = applePay.current;
    const ApplePay = window.ApplePaySession;
    if (busyRef.current || disabled || !setup || !ApplePay || !ApplePay.canMakePayments()) return;
    busyRef.current = true; setBusy(true); setMessage(null);
    const finish = () => { busyRef.current = false; setBusy(false); };
    try {
      const session = new ApplePay(4, {
        countryCode: setup.order.countryCode,
        currencyCode: setup.order.currency,
        merchantCapabilities: setup.merchant.merchantCapabilities,
        supportedNetworks: setup.merchant.supportedNetworks,
        requiredBillingContactFields: ["name", "postalAddress"],
        requiredShippingContactFields: [],
        total: { label: "MyOrder.fun", amount: setup.order.amount, type: "final" },
      });
      session.onvalidatemerchant = async event => {
        try { const { merchantSession } = await setup.session.validateMerchant({ validationUrl: event.validationURL }); session.completeMerchantValidation(merchantSession); }
        catch { setMessage("Apple Pay merchant validation failed. No payment was captured."); session.abort(); finish(); }
      };
      session.onpaymentauthorized = async event => {
        try {
          const attempt = await createProviderOrder();
          const result = await setup.session.confirmOrder({ orderId: attempt.providerOrderId, token: event.payment.token, billingContact: event.payment.billingContact, shippingContact: event.payment.shippingContact });
          if (result.status && result.status !== "APPROVED") throw new Error("Apple Pay order requires reconciliation");
          await capture(attempt.providerOrderId);
          session.completePayment({ status: ApplePay.STATUS_SUCCESS });
        } catch {
          session.completePayment({ status: ApplePay.STATUS_FAILURE });
          setMessage("Apple Pay could not be confirmed. Check order status before retrying.");
        } finally { finish(); }
      };
      session.oncancel = () => { finish(); void cancelAfterBuyerCancellation(); };
      // Apple requires construction and begin() to happen directly inside the
      // click gesture. All network-dependent configuration is prefetched.
      session.begin();
    } catch { finish(); setMessage("Apple Pay could not start. No payment was confirmed."); }
  }, [cancelAfterBuyerCancellation, capture, createProviderOrder, disabled]);
  const startGooglePay = useCallback(async () => {
    const wallet = googlePay.current;
    if (busyRef.current || disabled || !wallet) return;
    busyRef.current = true; setBusy(true); setMessage(null);
    try {
      const info = await readWalletOrderInfo();
      await wallet.client.loadPaymentData({
        ...wallet.config,
        transactionInfo: { countryCode: wallet.config.countryCode, currencyCode: info.currency, totalPriceStatus: "FINAL", totalPrice: info.amount },
        callbackIntents: ["PAYMENT_AUTHORIZATION"],
      });
    } catch { setUnresolvedCheckout(true); setMessage("Google Pay did not confirm payment. Resolve the unpaid checkout before restarting."); }
    finally { busyRef.current = false; setBusy(false); }
  }, [disabled, readWalletOrderInfo]);
  const startWallet = useCallback(async (method: Method) => {
    const session = sessions.current[method];
    if (busyRef.current || disabled || !session) return;
    busyRef.current = true; setBusy(true); setMessage(null);
    try {
      const providerOrder = createProviderOrder().then(row => ({ orderId: row.providerOrderId }));
      // PayPal selects popup, modal, or redirect as appropriate. Do not try a
      // second presentation mode after an ambiguous provider outcome.
      await session.start({ presentationMode: "auto" }, providerOrder);
    } catch { setMessage("PayPal checkout could not start; no payment was confirmed."); }
    finally { busyRef.current = false; setBusy(false); }
  }, [createProviderOrder, disabled]);
  const submitCardFields = useCallback(async (session: CardFieldsSession) => {
    if (busyRef.current || disabled) return;
    busyRef.current = true; setBusy(true); setMessage(null);
    try {
      // Selecting a card must not create a provider order. PayPal only gets
      // one after the buyer submits hosted fields and any 3DS challenge.
      const providerOrder = await createProviderOrder();
      const result = await session.submit(providerOrder.providerOrderId);
      if (result.state === "canceled") {
        await cancelAfterBuyerCancellation();
        return;
      }
      if (result.state !== "succeeded" || result.data?.orderId !== providerOrder.providerOrderId) {
        throw new Error("Card approval requires reconciliation");
      }
      await capture(providerOrder.providerOrderId);
    } catch {
      setMessage("Card payment could not be confirmed. Check order status before retrying.");
    } finally { busyRef.current = false; setBusy(false); }
  }, [cancelAfterBuyerCancellation, capture, createProviderOrder, disabled]);

  useEffect(() => {
    let disposed = false;
    async function start() {
      const configResponse = await fetch("/api/payments/config", { headers: await authHeaders(), credentials: "same-origin", cache: "no-store" });
      const config = await configResponse.json() as Config;
      if (!configResponse.ok || !config.enabled || !config.clientId) {
        setWalletEligible(false);
        setMessage("PayPal checkout is unavailable because live payment configuration is incomplete.");
        return;
      }
      let script = document.querySelector<HTMLScriptElement>('script[data-myorder-paypal-sdk="v6"]');
      if (!script) { script = document.createElement("script"); script.dataset.myorderPaypalSdk = "v6"; script.src = config.mode === "sandbox" ? "https://www.sandbox.paypal.com/web-sdk/v6/core" : "https://www.paypal.com/web-sdk/v6/core"; script.async = true; document.head.appendChild(script); }
      if (!window.paypal) await new Promise<void>((resolve, reject) => { script!.addEventListener("load", () => resolve(), { once: true }); script!.addEventListener("error", () => reject(new Error("PayPal SDK unavailable")), { once: true }); });
      if (disposed || !window.paypal) return;
      const sdk = await window.paypal.createInstance({ clientId: config.clientId, components: ["paypal-payments", "venmo-payments", "card-fields", "applepay-payments", "googlepay-payments"], pageType: "checkout" });
      const methods = await sdk.findEligibleMethods({ currencyCode: config.currency ?? "USD", countryCode: config.countryCode ?? "US", ...(Number.isFinite(eligibilityAmount) ? { amount: Number(eligibilityAmount).toFixed(2) } : {}) });
      if (disposed) return;
      const options = { onApprove: (data: { orderId: string }) => capture(data.orderId), onCancel: () => { void cancelAfterBuyerCancellation(); }, onError: () => setMessage("PayPal reported an error. Checkout remains pending for safe recovery; do not retry automatically.") };
      const supported: Array<{ method: Method; tag: string; label: string; create: () => WalletSession | Promise<WalletSession> | undefined }> = [
        { method: "paypal", tag: "paypal-button", label: "Pay with PayPal", create: () => sdk.createPayPalOneTimePaymentSession(options) },
        { method: "paylater", tag: "paypal-pay-later-button", label: "Pay Later", create: () => sdk.createPayLaterOneTimePaymentSession?.(options) },
        { method: "venmo", tag: "venmo-button", label: "Pay with Venmo", create: () => sdk.createVenmoOneTimePaymentSession?.(options) },
      ];
      const container = walletContainer.current;
      container?.replaceChildren();
      let eligibleCount = 0;
      const unavailable = (testId: string, label: string, reason: string) => {
        if (!container) return;
        const row = document.createElement("p");
        row.dataset.testid = testId;
        row.className = "rounded-sm border border-border/60 px-3 py-2 text-xs text-muted-foreground";
        row.textContent = `${label}: ${reason}`;
        container.appendChild(row);
      };
      for (const method of supported) {
        if (!container || !methods.isEligible(method.method)) {
          if (method.method === "venmo") unavailable("digital-option-venmo", "Venmo", "not available in this browser");
          continue;
        }
        const session = await method.create();
        if (!session) {
          if (method.method === "venmo") unavailable("digital-option-venmo", "Venmo", "not available in this browser");
          continue;
        }
        sessions.current[method.method] = session;
        const button = document.createElement(method.tag);
        button.setAttribute("type", "pay"); button.setAttribute("aria-label", method.label);
        if (method.method === "paypal") button.dataset.testid = "paypal-button";
        if (method.method === "venmo") button.dataset.testid = "digital-option-venmo";
        if (method.method === "paylater") {
          const details = methods.getDetails?.("paylater");
          if (!details?.productCode || !details.countryCode) continue;
          Object.assign(button, { productCode: details.productCode, countryCode: details.countryCode });
        }
        button.addEventListener("click", () => { void startWallet(method.method); });
        container.appendChild(button);
        eligibleCount++;
      }
      const returned = Object.values(sessions.current).find(session => session?.hasReturned?.());
      if (returned?.resume) {
        container?.replaceChildren();
        setWalletEligible(true);
        try {
          const pending = readPending() as { orderId?: number; id?: number; providerOrderId?: string; digital?: boolean; fundingSource?: "google_pay" } | null;
          if (!pending || Boolean(pending.digital) !== isDigital || !Number.isSafeInteger(pending.orderId) || !Number.isSafeInteger(pending.id) || !/^[A-Za-z0-9_-]{1,150}$/.test(pending.providerOrderId ?? "")) throw new Error("Missing checkout identity");
          internalOrderId.current = pending.orderId; attempt.current = { id: pending.id!, providerOrderId: pending.providerOrderId!, fundingSource: pending.fundingSource };
          await returned.resume();
        } catch { setMessage("PayPal return needs order recovery. Do not start another payment until the order is checked."); }
        return;
      }
      const cardSession = methods.isEligible("advanced_cards") ? sdk.createCardFieldsOneTimePaymentSession?.() : undefined;
      if (cardSession && container) {
        const cardForm = document.createElement("section");
        cardForm.dataset.testid = "paypal-card-fields";
        cardForm.className = "space-y-2 rounded-sm border border-border/60 p-3";
        const title = document.createElement("p");
        title.className = "text-sm font-semibold";
        title.textContent = "Credit or debit card";
        cardForm.appendChild(title);
        const fields = [
          { type: "number" as const, placeholder: "Card number", testId: "paypal-card-number" },
          { type: "expiry" as const, placeholder: "MM/YY", testId: "paypal-card-expiry" },
          { type: "cvv" as const, placeholder: "CVV", testId: "paypal-card-cvv" },
        ];
        for (const field of fields) {
          const fieldContainer = document.createElement("div");
          fieldContainer.dataset.testid = field.testId;
          // PayPal's hosted field fills its parent and requires definite dimensions.
          fieldContainer.className = "w-full rounded-sm border border-border bg-background px-2";
          fieldContainer.style.height = "48px";
          fieldContainer.style.width = "100%";
          fieldContainer.appendChild(cardSession.createCardFieldsComponent({ type: field.type, placeholder: field.placeholder, style: { input: { fontSize: "16px" } } }));
          cardForm.appendChild(fieldContainer);
        }
        const submit = document.createElement("button");
        submit.type = "button";
        submit.dataset.testid = "paypal-card-submit";
        submit.className = "w-full rounded-sm border border-border/60 bg-background px-3 py-2 text-sm font-semibold";
        submit.textContent = "Pay by card";
        submit.addEventListener("click", () => { void submitCardFields(cardSession); });
        cardForm.appendChild(submit);
        container.appendChild(cardForm);
        eligibleCount++;
      } else {
        unavailable("digital-option-debit", "Debit card", "not enabled for this PayPal account");
        unavailable("digital-option-credit", "Credit card", "not enabled for this PayPal account");
      }
      if (container && methods.isEligible("applepay") && sdk.createApplePayOneTimePaymentSession) {
        let appleScript = document.querySelector<HTMLScriptElement>('script[data-myorder-apple-pay="v1"]');
        if (!appleScript) { appleScript = document.createElement("script"); appleScript.dataset.myorderApplePay = "v1"; appleScript.src = "https://applepay.cdn-apple.com/jsapi/1.latest/apple-pay-sdk.js"; appleScript.crossOrigin = "anonymous"; appleScript.async = true; document.head.appendChild(appleScript); }
        if (!window.ApplePaySession) await new Promise<void>((resolve, reject) => { appleScript!.addEventListener("load", () => resolve(), { once: true }); appleScript!.addEventListener("error", () => reject(new Error("Apple Pay SDK unavailable")), { once: true }); });
      }
      if (container && methods.isEligible("applepay") && window.ApplePaySession?.canMakePayments() && sdk.createApplePayOneTimePaymentSession) {
        const quotedAmount = Number(eligibilityAmount);
        const walletOrder = orderId
          ? await readWalletOrderInfo()
          : Number.isFinite(quotedAmount) && quotedAmount > 0
            ? { amount: quotedAmount.toFixed(2), currency: config.currency ?? "USD", countryCode: config.countryCode ?? "US" }
            : null;
        if (!walletOrder) throw new Error("A server quote is required for Apple Pay");
        const session = await sdk.createApplePayOneTimePaymentSession();
        const merchant = await session.config();
        if (disposed) return;
        applePay.current = { session, merchant, order: walletOrder };
        const button = document.createElement("apple-pay-button");
        button.setAttribute("type", "pay"); button.setAttribute("buttonstyle", "black"); button.setAttribute("locale", "en"); button.setAttribute("aria-label", "Pay with Apple Pay");
        button.addEventListener("click", startApplePay);
        container.appendChild(button); eligibleCount++;
      } else if (!(methods.isEligible("applepay") && window.ApplePaySession?.canMakePayments())) {
        unavailable("digital-option-apple-pay", "Apple Pay", methods.isEligible("applepay") ? "not available on this device or browser" : "not enabled for this store's PayPal account");
      }
      if (container && methods.isEligible("googlepay") && sdk.createGooglePayOneTimePaymentSession) {
        const details = methods.getDetails?.("googlepay");
        if (details?.config) {
          let googleScript = document.querySelector<HTMLScriptElement>('script[data-myorder-google-pay="v1"]');
          if (!googleScript) { googleScript = document.createElement("script"); googleScript.dataset.myorderGooglePay = "v1"; googleScript.src = "https://pay.google.com/gp/p/js/pay.js"; googleScript.async = true; document.head.appendChild(googleScript); }
          if (!window.google?.payments?.api?.PaymentsClient) await new Promise<void>((resolve, reject) => { googleScript!.addEventListener("load", () => resolve(), { once: true }); googleScript!.addEventListener("error", () => reject(new Error("Google Pay SDK unavailable")), { once: true }); });
          const GooglePaymentsClient = window.google?.payments?.api?.PaymentsClient;
          if (GooglePaymentsClient && !disposed) {
            const session = sdk.createGooglePayOneTimePaymentSession();
            const paymentConfig = session.formatConfigForPaymentRequest(details.config);
            const paymentsClient = new GooglePaymentsClient({
              environment: config.mode === "sandbox" ? "TEST" : "PRODUCTION",
              paymentDataCallbacks: {
                onPaymentAuthorized: async paymentData => {
                  try {
                    const attempt = await createProviderOrder("google_pay");
                    const confirmed = await session.confirmOrder({ orderId: attempt.providerOrderId, paymentMethodData: paymentData.paymentMethodData });
                    if (confirmed.status !== "APPROVED") throw new Error("Google Pay requires additional provider action");
                    await capture(attempt.providerOrderId);
                    return { transactionState: "SUCCESS" };
                  } catch { setMessage("Google Pay could not be confirmed. Check order status before retrying."); return { transactionState: "ERROR", error: { message: "Payment could not be confirmed" } }; }
                },
              },
            });
            const ready = await paymentsClient.isReadyToPay({ allowedPaymentMethods: paymentConfig.allowedPaymentMethods, apiVersion: paymentConfig.apiVersion, apiVersionMinor: paymentConfig.apiVersionMinor });
            if (ready.result) {
              googlePay.current = { session, client: paymentsClient, config: paymentConfig };
              const button = paymentsClient.createButton({ onClick: () => { void startGooglePay(); } });
              button.setAttribute("aria-label", "Pay with Google Pay"); container.appendChild(button); eligibleCount++;
            } else unavailable("digital-option-google-pay", "Google Pay", "not available for this browser or PayPal account");
          } else unavailable("digital-option-google-pay", "Google Pay", "not available for this browser or PayPal account");
        } else unavailable("digital-option-google-pay", "Google Pay", "not available for this browser or PayPal account");
      } else unavailable("digital-option-google-pay", "Google Pay", "not available for this browser or PayPal account");
      unavailable("digital-option-cash-app", "Cash App", "not available through this PayPal account");
      setWalletEligible(eligibleCount > 0);
    }
    start().catch(() => { if (!disposed) { setWalletEligible(false); setMessage("Online PayPal checkout is unavailable."); } });
    return () => { disposed = true; };
  }, [authHeaders, cancelAfterBuyerCancellation, capture, createProviderOrder, eligibilityAmount, orderId, isDigital, readWalletOrderInfo, startApplePay, startGooglePay, startWallet, submitCardFields]);

  return <div className="space-y-3" aria-busy={busy}>
    <div ref={walletContainer} data-testid="paypal-wallet-container" aria-label="PayPal Wallet" />
    {walletEligible === null && <p className="text-xs text-muted-foreground">Loading secure PayPal checkout…</p>}
    {walletEligible === false && <p className="text-xs text-muted-foreground">PayPal Wallet is unavailable for this account or session.</p>}
    {isDigital && declinedRestart && <p className="text-xs text-muted-foreground" role="status">Payment was declined. Cancel the previous unpaid checkout to choose another payment method.</p>}
    {isDigital && unresolvedCheckout && <button type="button" disabled={busy} className="rounded-sm border px-3 py-2 text-sm" onClick={() => { void cancelAfterBuyerCancellation(); }}>Cancel previous unpaid checkout</button>}
    {message && <p className="text-xs text-muted-foreground" role="status">{message}</p>}
  </div>;
}
