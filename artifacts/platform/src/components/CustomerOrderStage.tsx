import { useEffect, useState } from "react";
import { useAuth } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, ExternalLink, MapPin, Truck, UserRound } from "lucide-react";
import { getGetOrderQueryKey } from "@workspace/api-client-react";
import AnimatedHourglass from "@/components/AnimatedHourglass";
import { useOrderEvents } from "@/hooks/useOrderEvents";
import { customerTracker, type CustomerPhase } from "@/lib/orderTracker";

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
  fulfillmentStatus: string | null;
  status: string | null;
  completedAt: string | null;
  etaAdjustedBySupervisor: boolean;
  courierStatus: string | null;
  courierName: string | null;
  liveArrivalAt: string | null;
  quoteDurationMinutes: number | null;
  arrived: boolean;
};

export type StageOrder = {
  id: number;
  status: string;
  fulfillmentStatus?: string | null;
  createdAt: string | Date;
  updatedAt?: string | Date | null;
  acceptedAt?: string | Date | null;
  estimatedReadyAt?: string | Date | null;
  etaAdjustedBySupervisor?: boolean | null;
  readyAt?: string | Date | null;
  completedAt?: string | Date | null;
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
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function withoutGeneralQueueNote(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const kept = value.split(/\n+/).map(line => line.trim()).filter(line => line && !/general\s*que/i.test(line));
  return kept.length ? kept.join("\n") : null;
}

const STEP_ORDER: CustomerPhase[] = ["placed", "preparing", "packaging", "ready_pickup", "courier_pickup", "en_route", "arriving", "delivered"];

export function CustomerOrderStage({ order }: { order: StageOrder }) {
  const { getToken } = useAuth();
  const queryClient = useQueryClient();
  const [elapsed, setElapsed] = useState(0);
  const [stage, setStage] = useState<StagePayload | null>(null);

  useEffect(() => {
    const start = performance.now();
    setElapsed(0);
    const timer = setInterval(() => setElapsed(performance.now() - start), 1000);
    return () => clearInterval(timer);
  }, [order.serverNow, stage?.acceptedAt, stage?.fulfillmentStatus, stage?.courierStatus, stage?.completedAt]);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const token = await getToken();
      const response = await fetch(`/api/orders/${order.id}/stage`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (response.ok && !cancelled) {
        const data = await response.json() as Partial<StagePayload>;
        if (data && typeof data === "object" && "preparerName" in data) setStage(data as StagePayload);
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 8000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [getToken, order.id, order.updatedAt]);

  useOrderEvents((event) => {
    if (event.orderId !== order.id) return;
    if (event.type === "order.updated" || event.type === "order.ready" || event.type === "order.assigned") {
      queryClient.invalidateQueries({ queryKey: getGetOrderQueryKey(order.id) });
    }
  });

  const serverNow = Date.parse(asIso(order.serverNow) ?? "");
  const method = stage?.deliveryMethod ?? order.deliveryMethod;
  const delivery = method === "uber_direct" || method === "csr_delivery" || method === "manual_delivery";
  const tracker = customerTracker({
    createdAt: asIso(order.createdAt) ?? new Date().toISOString(),
    acceptedAt: stage?.acceptedAt ?? asIso(order.acceptedAt),
    estimatedReadyAt: stage?.estimatedReadyAt ?? asIso(order.estimatedReadyAt),
    etaAdjustedBySupervisor: stage?.etaAdjustedBySupervisor ?? order.etaAdjustedBySupervisor ?? false,
    readyAt: stage?.readyAt ?? asIso(order.readyAt),
    completedAt: stage?.completedAt ?? asIso(order.completedAt),
    fulfillmentStatus: stage?.fulfillmentStatus ?? order.fulfillmentStatus,
    status: stage?.status ?? order.status,
    deliveryMethod: method,
    departedAt: stage?.departedAt ?? null,
    arrived: stage?.arrived === true,
    courierStatus: stage?.courierStatus ?? null,
    quoteDurationMinutes: stage?.quoteDurationMinutes ?? order.deliveryQuote?.duration ?? null,
    liveArrivalAt: stage?.liveArrivalAt ?? null,
  }, Number.isFinite(serverNow) ? serverNow + elapsed : Date.now());

  if (!tracker.visible) return null;

  const preparer = stage?.preparerName || "Waiting to start";
  const steps = [
    { id: "preparing", label: "Preparing", phases: ["placed", "preparing"] },
    { id: "packaging", label: "Packaging", phases: ["packaging"] },
    { id: "ready", label: delivery ? "Ready for courier pickup" : "Ready for pickup", phases: ["ready_pickup", "courier_pickup"] },
    ...(delivery ? [
      { id: "en_route", label: "Driver en route", phases: ["en_route"] },
      { id: "arriving", label: "Driver arriving", phases: ["arriving"] },
    ] : []),
    { id: "delivered", label: delivery ? "Delivered" : "Picked up", phases: ["delivered"] },
  ];
  const currentRank = STEP_ORDER.indexOf(tracker.phase);
  const remaining = tracker.remainingMs;
  const mins = Math.floor((remaining ?? 0) / 60000);
  const secs = Math.floor(((remaining ?? 0) % 60000) / 1000);
  const finished = tracker.phase === "delivered";
  const ready = tracker.phase === "ready_pickup" || tracker.phase === "courier_pickup";
  const specialNotes = withoutGeneralQueueNote(stage ? stage.specialNotes : order.notes);
  const pickupInstructions = withoutGeneralQueueNote(stage?.pickupInstructions);
  const arrivalLabel = clock(tracker.arrivalAt);

  return (
    <section className="stage-aurora relative overflow-hidden rounded-3xl border border-primary/30 p-5 sm:p-8" data-testid="customer-hourglass-panel">
      <style>{`
        .stage-aurora { background: linear-gradient(120deg, rgba(37,99,235,0.16), rgba(15,23,42,0.2), rgba(16,185,129,0.12), rgba(99,102,241,0.18)); background-size: 280% 280%; animation: stage-aurora 16s ease infinite; }
        @keyframes stage-aurora { 0% { background-position: 0% 40%; } 50% { background-position: 100% 60%; } 100% { background-position: 0% 40%; } }
        @media (prefers-reduced-motion: reduce) { .stage-aurora { animation: none; } }
      `}</style>
      <div className="relative grid gap-8 lg:grid-cols-[280px_1fr]">
        <div className="flex flex-col items-center text-center">
          <AnimatedHourglass size={230} message={tracker.label} progress={tracker.progress} />
          <div className="mt-2 w-full" data-testid="hourglass-countdown">
            <div className="font-mono text-4xl font-bold tracking-tight text-primary" data-testid="customer-countdown">
              {finished ? "Done" : ready ? "Ready" : remaining == null ? "--:--" : `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`}
            </div>
            <p className="mt-1 text-[11px] uppercase tracking-[0.22em] text-muted-foreground">
              {finished ? "order complete" : ready ? "ready now" : tracker.phase === "placed" ? "estimated ready time" : "until ready"}
            </p>
          </div>
          <p className="mt-3 max-w-xs text-sm text-foreground/90" data-testid="customer-stage-message" role="status" aria-live="polite">{tracker.label}</p>
        </div>
        <div className="space-y-4">
          <ol className="grid gap-2 sm:grid-cols-3" data-testid="customer-order-steps">
            {steps.map((step) => {
              const rank = Math.min(...step.phases.map(phase => STEP_ORDER.indexOf(phase as CustomerPhase)));
              const done = currentRank > rank || finished;
              const active = step.phases.includes(tracker.phase);
              return (
                <li key={step.id} className={`rounded-2xl border px-3 py-3 ${done ? "border-emerald-400/40 bg-emerald-500/10" : active ? "border-primary/50 bg-primary/15" : "border-border/40 bg-background/40"}`} data-testid={`customer-step-${step.id}`}>
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    {done ? <CheckCircle2 size={13} className="text-emerald-300" /> : <span className={`inline-block h-2 w-2 rounded-full ${active ? "animate-pulse bg-primary" : "bg-muted-foreground/40"}`} />}
                    {step.label}
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-border/40 bg-background/70 p-4">
              <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-widest text-primary"><UserRound size={13} /> Preparing</div>
              <div className="mt-1 text-lg font-semibold" data-testid="customer-preparer">{preparer}</div>
            </div>
            <div className="rounded-2xl border border-border/40 bg-background/70 p-4">
              <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-widest text-primary"><Clock size={13} /> Ready</div>
              <div className="mt-1 text-lg font-semibold" data-testid="customer-ready-time">{ready || finished ? tracker.label : clock(tracker.pickupReadyAt) ? `Around ${clock(tracker.pickupReadyAt)}` : "30 minutes"}</div>
            </div>
            {pickupInstructions && !delivery && (
              <div className="rounded-2xl border border-border/40 bg-background/70 p-4 sm:col-span-2" data-testid="customer-pickup-instructions">
                <div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-widest text-primary"><MapPin size={13} /> Pickup</div>
                <p className="mt-1 text-sm whitespace-pre-wrap">{pickupInstructions}</p>
              </div>
            )}
            {specialNotes && (
              <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-4 sm:col-span-2" data-testid="customer-special-notes">
                <div className="text-[10px] font-semibold uppercase tracking-widest text-amber-200">Special notes</div>
                <p className="mt-1 text-sm whitespace-pre-wrap">{specialNotes}</p>
              </div>
            )}
          </div>
          {delivery && (
            <div className="rounded-2xl border border-primary/30 bg-background/75 p-4" data-testid={method === "uber_direct" ? "customer-uber-info" : "customer-personal-delivery"}>
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-primary"><Truck size={14} /> Delivery</div>
              <div className="mt-2 grid gap-3 text-sm sm:grid-cols-3">
                <div><div className="text-[10px] uppercase text-muted-foreground">Status</div><div data-testid="customer-courier-status">{stage?.deliveryLabel ?? tracker.label}</div></div>
                <div><div className="text-[10px] uppercase text-muted-foreground">Courier</div><div data-testid="customer-courier-name">{stage?.courierName ?? "Waiting for a courier"}</div></div>
                <div><div className="text-[10px] uppercase text-muted-foreground">Arrival</div><div data-testid="customer-arrival">{arrivalLabel ?? "Waiting for dispatch"}</div></div>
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
