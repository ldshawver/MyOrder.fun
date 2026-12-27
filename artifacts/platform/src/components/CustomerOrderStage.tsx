import { useEffect, useState } from "react";
import { useAuth } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, ExternalLink, MapPin, Truck, UserRound } from "lucide-react";
import { getGetOrderQueryKey } from "@workspace/api-client-react";
import AnimatedHourglass from "@/components/AnimatedHourglass";
import { useOrderEvents } from "@/hooks/useOrderEvents";
import { customerOrderNeedsPaymentConfirmation, customerOrderStatusLabel, customerOrderUnderReview, customerTracker, isCustomerOrderClosed } from "@/lib/orderTracker";

type StagePayload = {
  preparerName: string | null;
  pickupInstructions: string | null;
  specialNotes: string | null;
  acceptedAt: string | null;
  estimatedReadyAt: string | null;
  readyAt: string | null;
  pickupAt: string | null;
  deliveryMethod: string | null;
  deliveryLabel: string | null;
  departedAt: string | null;
};

export type StageOrder = {
  id: number;
  status: string;
  paymentStatus?: string;
  selectedPaymentMethod?: string | null;
  paymentMethod?: string | null;
  fulfillmentStatus?: string | null;
  createdAt: string | Date;
  updatedAt?: string | Date | null;
  pickupAt?: string | Date | null;
  pickupSchedule?: Record<string, unknown> | null;
  estimatedReadyAt?: string | Date | null;
  readyAt?: string | Date | null;
  serverNow?: string | Date | null;
  deliveryMethod?: string | null;
  deliveryFee?: number | null;
  notes?: string | null;
  trackingUrl?: string | null;
  deliveryQuote?: { dropoffEta?: string | null; duration?: number | null } | null;
};

function asIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function clock(value?: string | null) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function withoutGeneralQueueNote(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const kept = value.split(/\n+/).map(line => line.trim()).filter(line => line && !/general\s*que/i.test(line));
  return kept.length ? kept.join("\n") : null;
}

export function CustomerOrderStage({ order, subscribeToEvents = true }: { order: StageOrder; subscribeToEvents?: boolean }) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();
  const [elapsed, setElapsed] = useState(0);
  const terminal = isCustomerOrderClosed(order.status);
  const review = customerOrderUnderReview(order);
  const paymentPending = customerOrderNeedsPaymentConfirmation(order);
  const canLoadStage = !terminal && !review && !paymentPending;
  const orderKey = JSON.stringify([order.id, asIso(order.updatedAt), order.status, order.fulfillmentStatus, order.paymentStatus, order.deliveryMethod]);
  const [stageResult, setStageResult] = useState<{ key: string; data: StagePayload } | null>(null);
  const stage = canLoadStage && stageResult?.key === orderKey ? stageResult.data : null;

  useEffect(() => {
    if (!canLoadStage) return;
    const start = performance.now();
    setElapsed(0);
    const timer = setInterval(() => setElapsed(performance.now() - start), 1000);
    return () => clearInterval(timer);
  }, [order.serverNow, canLoadStage]);

  useEffect(() => {
    if (!canLoadStage) return;
    let cancelled = false;
    let pending: AbortController | null = null;
    const refresh = async () => {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => controller.abort(), 7500);
      try {
        const token = await getToken();
        if (!token || cancelled) throw new Error("No authenticated session");
        const response = await fetch(`/api/orders/${order.id}/stage`, {
          headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error("Order stage unavailable");
        const data = await response.json() as Partial<StagePayload>;
        if (!cancelled) setStageResult(data && typeof data === "object" && "preparerName" in data
          ? { key: orderKey, data: data as StagePayload } : null);
      } catch {
        // Never keep old pickup directions when a refresh or authorization fails.
        if (!cancelled) setStageResult(null);
      } finally {
        clearTimeout(timeout);
        if (pending === controller) pending = null;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 8000);
    return () => { cancelled = true; pending?.abort(); clearInterval(timer); };
  }, [getToken, order.id, orderKey, canLoadStage]);

  useOrderEvents((event) => {
    if (event.orderId !== order.id) return;
    if (event.type === "order.updated" || event.type === "order.ready" || event.type === "order.assigned") {
      queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
    }
  }, subscribeToEvents && !terminal);

  if (terminal || review) return (
    <section role="status" className="rounded-xl border p-4" data-testid="customer-closed-status">
      <h2 className="font-bold" data-testid="customer-order-status">{customerOrderStatusLabel(order)}</h2>
      <p className="mt-2 text-sm">{order.status === "closed_for_payment_review" ? "Payment remains unresolved; contact the store about this order."
        : review ? "The store needs to review your order. Contact the store before attempting another payment or pickup."
          : "This order is no longer active. Its details remain in your order history."}</p>
    </section>
  );
  if (paymentPending) return (
    <section role="status" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4" data-testid="customer-payment-pending">
      <h2 className="font-bold">Payment not confirmed</h2>
      <p className="mt-1 font-medium" data-testid="customer-order-status">{customerOrderStatusLabel(order)}</p>
      <p className="mt-2 text-sm">Your order was received, but payment has not been verified. It is not cleared for pickup or delivery.</p>
      <p className="mt-1 text-sm">Check the payment section on your order details. If your payment account shows a charge, contact the store before trying again.</p>
    </section>
  );

  const serverNow = Date.parse(asIso(order.serverNow) ?? "");
  const pickupAt = asIso(stage?.pickupAt ?? order.pickupAt);
  const scheduledPickup = order.deliveryMethod === "pickup" && (stage?.deliveryMethod == null || stage.deliveryMethod === "pickup")
    && order.pickupSchedule?.mode === "scheduled" ? pickupAt : null;
  const scheduledLabel = scheduledPickup && (typeof order.pickupSchedule?.localLabel === "string"
    ? order.pickupSchedule.localLabel
    : new Date(scheduledPickup).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
  const tracker = customerTracker({
    createdAt: asIso(order.createdAt) ?? new Date().toISOString(),
    estimatedReadyAt: scheduledPickup ?? stage?.estimatedReadyAt ?? asIso(order.estimatedReadyAt),
    readyAt: stage?.readyAt ?? asIso(order.readyAt),
    fulfillmentStatus: order.fulfillmentStatus,
    status: order.status,
    deliveryMethod: stage?.deliveryMethod ?? order.deliveryMethod,
  }, Number.isFinite(serverNow) ? serverNow + elapsed : Date.now());

  const method = stage?.deliveryMethod ?? order.deliveryMethod;
  const pickup = order.deliveryMethod === "pickup" && (stage?.deliveryMethod == null || stage.deliveryMethod === "pickup");
  const personal = method === "csr_delivery";
  const uber = method === "uber_direct";
  const delivery = !!method && method !== "pickup";
  const state = (order.fulfillmentStatus ?? order.status ?? "submitted").toLowerCase();
  const accepted = Boolean(stage?.acceptedAt);
  const awaitingCloseout = tracker.phase === "awaiting_closeout" || (delivery && stage?.deliveryLabel?.startsWith("Delivered") === true);
  const ready = !awaitingCloseout && tracker.phase === "ready";
  const waitingForPickup = scheduledLabel && !ready && !awaitingCloseout;
  const stageMessage = awaitingCloseout ? "Awaiting the store's final order closeout."
    : waitingForPickup ? `Your order is scheduled for pickup at ${scheduledLabel}.`
      : delivery && stage?.deliveryLabel ? stage.deliveryLabel : tracker.label;
  const statusLabel = awaitingCloseout ? "Awaiting order closeout" : customerOrderStatusLabel(order);
  const preparing = accepted || ["in_progress", "preparing", "processing", "accepted"].includes(state);
  const preparer = stage?.preparerName || (accepted || preparing ? "Your specialist" : "Waiting for a specialist");
  const steps = [
    { id: "received", label: "Received", detail: "Your order is in." },
    { id: "started", label: "Started", detail: accepted || preparing ? `${preparer} is on it.` : "A specialist will start it." },
    { id: "preparing", label: "Preparing", detail: stageMessage },
    { id: "ready", label: personal ? "Heading out" : uber ? "Driver" : "Ready", detail: delivery ? "Delivery updates appear here." : pickup ? "Pickup begins when the store confirms it is ready." : "Awaiting store handoff." },
    { id: "finish", label: "Closeout", detail: "The store will close the order when fulfillment is complete." },
  ];
  const current = awaitingCloseout || tracker.phase === "delivery" ? 4 : ready ? 3 : preparing ? 2 : accepted ? 1 : 0;
  const remaining = tracker.remainingMs;
  const mins = Math.floor((remaining ?? 0) / 60000);
  const secs = Math.floor(((remaining ?? 0) % 60000) / 1000);
  const readyClock = clock(stage?.estimatedReadyAt ?? asIso(order.estimatedReadyAt));
  const specialNotes = withoutGeneralQueueNote(stage ? stage.specialNotes : order.notes);
  const pickupInstructions = withoutGeneralQueueNote(stage?.pickupInstructions);

  return (
    <section className="stage-aurora relative overflow-hidden rounded-3xl border border-primary/30 p-5 sm:p-8" data-testid="customer-hourglass-panel">
      <style>{`
        .stage-aurora { background: linear-gradient(120deg, rgba(37,99,235,0.16), rgba(15,23,42,0.2), rgba(16,185,129,0.12), rgba(99,102,241,0.18)); background-size: 280% 280%; animation: stage-aurora 16s ease infinite; }
        @keyframes stage-aurora { 0% { background-position: 0% 40%; } 50% { background-position: 100% 60%; } 100% { background-position: 0% 40%; } }
        @media (prefers-reduced-motion: reduce) { .stage-aurora { animation: none; } }
      `}</style>
      <h2 className="relative mb-5 text-xl font-bold" data-testid="customer-order-status" aria-live="polite">{statusLabel}</h2>
      <div className="relative grid gap-8 lg:grid-cols-[280px_1fr]">
        <div className="flex flex-col items-center text-center">
          <AnimatedHourglass size={230} message={stageMessage} progress={tracker.phase === "placed" && tracker.progress === 0 ? undefined : tracker.progress} />
          <div className="mt-2 w-full" data-testid="hourglass-countdown">
            <div className={`font-mono text-4xl font-bold tracking-tight ${tracker.phase === "overdue" ? "text-amber-300" : "text-primary"}`}>
              {awaitingCloseout ? "Closeout" : tracker.phase === "delivery" ? "En route" : ready ? "Ready" : waitingForPickup ? "Scheduled" : remaining == null ? "Pending" : `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`}
            </div>
            <p className="mt-1 text-[11px] uppercase tracking-[0.22em] text-muted-foreground">
              {awaitingCloseout ? "awaiting the store" : tracker.phase === "delivery" ? "on the way" : ready ? "ready now" : waitingForPickup ? "scheduled pickup" : remaining == null ? "awaiting estimated ready time" : tracker.phase === "overdue" ? "finishing up" : "until ready"}
            </p>
          </div>
          <p className="mt-3 max-w-xs text-sm text-foreground/90" data-testid="customer-stage-message" role="status" aria-live="polite">{stageMessage}</p>
        </div>
        <div className="space-y-4">
          <ol className="grid gap-2 sm:grid-cols-5" data-testid="customer-order-steps">
            {steps.map((step, index) => {
              const done = index < current;
              const active = index === current;
              return (
                <li key={step.id} className={`rounded-2xl border px-3 py-3 ${done ? "border-emerald-400/40 bg-emerald-500/10" : active ? "border-primary/50 bg-primary/15" : "border-border/40 bg-background/40"}`}>
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    {done ? <CheckCircle2 size={13} className="text-emerald-300" /> : <span className={`inline-block h-2 w-2 rounded-full ${active ? "animate-pulse bg-primary" : "bg-muted-foreground/40"}`} />}
                    {step.label}
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{step.detail}</p>
                </li>
              );
            })}
          </ol>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-border/40 bg-background/70 p-4">
              <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-widest text-primary"><UserRound size={13} /> Preparing</div>
              <div className="mt-1 text-lg font-semibold" data-testid="customer-preparer">{preparer}</div>
              <p className="text-xs text-muted-foreground">{accepted || preparing ? "Accepted and in progress." : waitingForPickup ? "Preparation is scheduled." : "The countdown starts when this order is accepted."}</p>
            </div>
            <div className="rounded-2xl border border-border/40 bg-background/70 p-4">
              <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-widest text-primary"><Clock size={13} /> Ready</div>
              <div className="mt-1 text-lg font-semibold" data-testid="customer-ready-time">{awaitingCloseout ? "Awaiting closeout" : ready ? "Ready now" : waitingForPickup ? scheduledLabel : readyClock ? `Around ${readyClock}` : "Estimated time pending"}</div>
            </div>
            {pickup && (
              <div className="rounded-2xl border border-primary/40 bg-background/70 p-4 sm:col-span-2" data-testid="customer-pickup-instructions">
                <div className="flex items-center gap-2 font-semibold text-primary"><MapPin size={16} /> Pickup instructions</div>
                <p className="mt-2 text-sm whitespace-pre-wrap">{pickupInstructions ?? "Pickup instructions are pending. Confirm with the store before traveling or collecting your order."}</p>
                {!ready && !awaitingCloseout && <p className="mt-2 text-xs text-muted-foreground">Please wait for Ready for pickup before arriving.</p>}
              </div>
            )}
            {specialNotes && (
              <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-4 sm:col-span-2" data-testid="customer-special-notes">
                <div className="text-[10px] font-semibold uppercase tracking-widest text-amber-200">Special notes</div>
                <p className="mt-1 text-sm whitespace-pre-wrap">{specialNotes}</p>
              </div>
            )}
          </div>
          {(personal || uber) && (
            <div className="rounded-2xl border border-primary/30 bg-background/75 p-4" data-testid={personal ? "customer-personal-delivery" : "customer-uber-info"}>
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-primary"><Truck size={14} /> Delivery</div>
              <div className="mt-2 grid gap-3 text-sm sm:grid-cols-3">
                <div><div className="text-[10px] uppercase text-muted-foreground">Status</div><div data-testid="customer-courier-status">{stage?.deliveryLabel ?? (personal ? "Your specialist is handling this delivery." : "Driver updates appear here.")}</div></div>
                <div><div className="text-[10px] uppercase text-muted-foreground">Fee</div><div>{order.deliveryFee != null ? `$${order.deliveryFee.toFixed(2)}` : "Quoted at checkout"}</div></div>
                <div><div className="text-[10px] uppercase text-muted-foreground">Arrival</div><div>{clock(order.deliveryQuote?.dropoffEta) ?? (order.deliveryQuote?.duration ? `${order.deliveryQuote.duration} min` : "Waiting for dispatch")}</div></div>
              </div>
              {order.trackingUrl && (
                <a href={order.trackingUrl} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
                  Track the driver <ExternalLink size={12} />
                </a>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
