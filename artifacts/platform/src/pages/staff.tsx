import { Component, type ErrorInfo, type ReactNode, useState, useEffect, useCallback } from "react";
import { useGetCurrentUser, type Order, type OrderItem } from "@workspace/api-client-react";
import { CsrAlertBanner } from "@/components/CsrAlertBanner";
import { useOrderEvents } from "@/hooks/useOrderEvents";
import { DebugPanel, type DebugEntry } from "@/components/debug-panel";

import { Link, useLocation } from "wouter";
import {
  ChevronRight, Package, Clock, RefreshCw, LogIn, LogOut,
  Activity, Users, BarChart3, Boxes, Wifi, X, CheckCircle2,
  Printer, Truck, HandshakeIcon, DoorOpen, AlertTriangle, Loader2,
  CreditCard, Banknote, ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@clerk/react";
import { staffFulfillmentAction, STAFF_FULFILLMENT_STATUSES, staffVisibleFulfillmentState } from "@/lib/staffFulfillmentAction";
import {
  csrArrivalLabel,
  csrDeliveryKind,
  csrElapsedLabel,
  csrFulfillmentKind,
  csrItemName,
  csrOrderLane,
  csrOrderSection,
  csrPaymentLabel,
  csrPromisedLabel,
  csrStatusLabel,
  quotedDropoffEta,
  sortOrdersOldestFirst,
  type CsrBoardSection,
} from "@/lib/csrOrderBoard";
import { staffQueueView, visibleStaffPanels } from "@/lib/staffQueueViews";
import { expectedEndingQuantity } from "@/lib/shiftInventory";

type ExtendedOrder = Order & {
  fulfillmentStatus?: string | null;
  paymentMethod?: string | null;
  selectedPaymentMethod?: string | null;
  fundingSource?: string | null;
  assignedCsrName?: string | null;
  assignedShiftId?: number | null;
};
type ExtendedOrderItem = OrderItem & {
  labName?: string;
  luciferCruzName?: string;
  receiptName?: string;
  alavontName?: string | null;
};
type GeneralQueueSessionState = {
  session: { id: number; status: string; openedAt: string; openingBalance: string; locationId: number; registerBoxId: number | null; locationName?: string; registerLabel?: string | null; accountableCash?: string; expectedClosingCash?: string; opener?: { firstName?: string | null; lastName?: string | null; email?: string | null } | null } | null;
  participants: { id: number; firstName?: string | null; lastName?: string | null; email?: string | null; joinedAt: string }[];
};
type GeneralSessionOptions = {
  locations: { locationId: number; locationName: string }[];
  boxes: { registerBoxId: number; registerLabel: string; locationIds: number[] }[];
  eligibleCsrs: { id: number; firstName?: string | null; lastName?: string | null; email?: string | null }[];
};

function safeArray<T>(value: T[] | null | undefined): T[];
function safeArray<T>(value: unknown): T[];
function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value : [];
}

function formatCourierEta(value?: string | null) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

const ORDER_SECTIONS: { id: CsrBoardSection; title: string }[] = [
  { id: "general", title: "General Queue" },
  { id: "in_progress", title: "In Progress" },
  { id: "ready", title: "Ready" },
];

// ─── Types ────────────────────────────────────────────────────────────────────

type TemplateRow = {
  id: number;
  sectionName: string | null;
  itemName: string | null;
  rowType: string;
  unitType: string;
  startingQuantityDefault: number;
  catalogItemId: number | null;
  displayOrder: number;
  menuPrice: number | null;
  payoutPrice: number | null;
};

type InventorySnapshot = { templateItemId: number; quantityStart: number };
type CsrBoxOption = { id: string; label: string };
type ShiftLocationOption = { id: string; label: string; address?: string; pickupInstructionId?: string; deliveryOptionId?: string };
type DeliveryOption = { id: string; label: string; instructions?: string; separatePaymentRequired?: boolean };
type PrinterNetworkConfig = { onsiteMode: string; ssid: string; passwordSet?: boolean; raspberryPiBluetooth?: boolean; approvedSsids?: string[] };
type ShiftSetup = {
  boxAssignmentId: string;
  shiftLocationId: string;
  deliveryOptionId: string;
  wifiReady: boolean;
  printerReady: boolean;
  locationReady: boolean;
  csrDeliveryOptIn?: boolean;
  deliveryMode?: "personal" | "uber";
  wifiSsid?: string;
  pickupNote?: string;
  inventoryConfirmed?: boolean;
};

type EnrichedItem = {
  id: number;
  templateItemId: number | null;
  sectionName: string | null;
  rowType: string;
  unitType: string;
  displayOrder: number;
  catalogItemId: number | null;
  itemName: string;
  unitPrice: number;
  quantityStart: number;
  quantitySold: number;
  quantityEnd: number | null;
  quantityEndActual: number | null;
  discrepancy: number | null;
  isFlagged: boolean;
};

type ShiftStats = {
  orderCount: number;
  totalRevenue: number;
  cashSales: number;
  cardSales: number;
  compSales: number;
  paymentTotals?: Record<string, number>;
  byItem: { catalogItemId: number; name: string; qtySold: number; revenue: number }[];
  byCustomer: { customerId: number; name: string; orderCount: number; total: number; paymentMethod: string }[];
};

type ActiveShift = {
  id: number;
  techId: number;
  status: string;
  ipAddress: string | null;
  boxAssignmentId: string | null;
  clockedInAt: string;
  cashBankStart: number;
  accountableCash?: number;
  runningCashBank: number;
  csrDeliveryOptIn: boolean;
  deliveryMode?: "personal" | "uber" | null;
  csrDeliveryEarnings: number;
  inventory: EnrichedItem[];
  stats: ShiftStats;
};


type RawShift = Partial<ActiveShift> & {
  tech_id?: number | null;
  box_assignment_id?: string | null;
  setupJson?: unknown;
  setup_json?: unknown;
};

const emptyShiftStats = (): ShiftStats => ({
  orderCount: 0,
  totalRevenue: 0,
  cashSales: 0,
  cardSales: 0,
  compSales: 0,
  paymentTotals: {},
  byItem: [],
  byCustomer: [],
});

function normalizeActiveShift(raw: RawShift | null | undefined): ActiveShift | null {
  if (!raw || raw.status == null) return null;
  const stats = raw.stats ?? emptyShiftStats();
  return {
    id: Number(raw.id ?? 0),
    techId: Number(raw.techId ?? raw.tech_id ?? 0),
    status: String(raw.status),
    ipAddress: raw.ipAddress ?? null,
    boxAssignmentId: raw.boxAssignmentId ?? raw.box_assignment_id ?? null,
    clockedInAt: raw.clockedInAt ?? new Date().toISOString(),
    cashBankStart: Number(raw.cashBankStart ?? 0),
    accountableCash: Number(raw.accountableCash ?? raw.stats?.cashSales ?? 0),
    runningCashBank: Number(raw.runningCashBank ?? raw.cashBankStart ?? 0),
    csrDeliveryOptIn: Boolean(raw.csrDeliveryOptIn),
    deliveryMode: raw.deliveryMode === "personal" || raw.deliveryMode === "uber"
      ? raw.deliveryMode
      : ((raw.setupJson ?? raw.setup_json) as { deliveryMode?: unknown } | null | undefined)?.deliveryMode === "personal"
        || ((raw.setupJson ?? raw.setup_json) as { deliveryMode?: unknown } | null | undefined)?.deliveryMode === "uber"
        ? ((raw.setupJson ?? raw.setup_json) as { deliveryMode: "personal" | "uber" }).deliveryMode
        : raw.csrDeliveryOptIn ? "personal" : null,
    csrDeliveryEarnings: Number(raw.csrDeliveryEarnings ?? 0),
    inventory: safeArray<EnrichedItem>(raw.inventory),
    stats: {
      ...emptyShiftStats(),
      ...stats,
      paymentTotals: stats.paymentTotals ?? {},
      byItem: safeArray<ShiftStats["byItem"][number]>(stats.byItem),
      byCustomer: safeArray<ShiftStats["byCustomer"][number]>(stats.byCustomer),
    },
  };
}

class StaffErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Staff page crashed", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="max-w-2xl mx-auto rounded-2xl border border-red-500/30 bg-red-500/10 p-6 text-red-100" data-testid="staff-error-card">
          <div className="flex items-center gap-2 text-lg font-bold text-red-300">
            <AlertTriangle size={18} /> Staff dashboard hit an error
          </div>
          <p className="mt-2 text-sm text-red-100/80">Refresh the page or contact support if this keeps happening.</p>
          <pre className="mt-4 max-h-40 overflow-auto rounded-xl bg-black/30 p-3 text-xs text-red-100/80">
            {this.state.error.message}
          </pre>
          <Button className="mt-4 rounded-xl" onClick={() => window.location.reload()}>Reload /staff</Button>
        </div>
      );
    }
    return this.props.children;
  }
}

// ─── Shift hook ───────────────────────────────────────────────────────────────

function useShift(getToken: () => Promise<string | null>) {
  const [shift, setShift] = useState<ActiveShift | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchShift = useCallback(async () => {
    try {
      const token = await getToken();
      const res = await fetch("/api/shifts/current", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setShift(normalizeActiveShift(data.shift as RawShift));
      }
    } catch { /* ignore fetch errors */ }
    setLoading(false);
  }, [getToken]);

  useEffect(() => { fetchShift(); }, [fetchShift]);

  return { shift, setShift, loading, refetch: fetchShift };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtQty(n: number | null | undefined, unitType: string) {
  if (n == null) return "—";
  return unitType === "G" ? `${n.toFixed(1)} g` : String(n);
}

function fmtMoney(n: number) {
  return `$${n.toFixed(2)}`;
}

function normalizeUiRole(role: string | null | undefined): "global_admin" | "admin" | "supervisor" | "csr" | "user" {
  const normalized = role?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "global_admin") return "global_admin";
  if (normalized === "admin") return "admin";
  if (normalized === "supervisor") return "supervisor";
  if (normalized === "csr" || normalized === "customer_service_representative" || normalized === "csr" || normalized === "qsr" || normalized === "customer_service" || normalized === "customer_service_specialist" || normalized === "customer_success" || normalized === "service_rep" || normalized === "business_sitter" || normalized === "sales_rep" || normalized === "lab_tech" || normalized === "lab_technician") {
    return "csr";
  }
  return "user";
}

// ─── Clock-In Panel ───────────────────────────────────────────────────────────

const CLOCK_IN_DEFAULT_BOXES: CsrBoxOption[] = [
  { id: "sales-box-1", label: "CSR Sales Box 1" },
  { id: "sales-box-2", label: "CSR Sales Box 2" },
];

function ClockInPanel({ onClockIn, getToken }: {
  onClockIn: (snapshot: InventorySnapshot[], cashBankStart: number, setup: ShiftSetup) => Promise<void>;
  getToken: () => Promise<string | null>;
}) {
  const [template, setTemplate] = useState<TemplateRow[]>([]);
  const [boxes, setBoxes] = useState<CsrBoxOption[]>(CLOCK_IN_DEFAULT_BOXES);
  const [boxAssignmentId, setBoxAssignmentId] = useState("sales-box-1");
  const [shiftLocations, setShiftLocations] = useState<ShiftLocationOption[]>([]);
  const [deliveryOptions, setDeliveryOptions] = useState<DeliveryOption[]>([]);
  const [printerNetworkConfig, setPrinterNetworkConfig] = useState<PrinterNetworkConfig | null>(null);
  const [shiftLocationId, setShiftLocationId] = useState("sales-box-1");
  const [deliveryOptionId, setDeliveryOptionId] = useState("pickup");
  const [wifiReady, setWifiReady] = useState(false);
  const [printerReady, setPrinterReady] = useState(false);
  const [locationReady, setLocationReady] = useState(false);
  const [wifiSsid, setWifiSsid] = useState("");
  const [pickupNote, setPickupNote] = useState("");
  const [deliveryMode, setDeliveryMode] = useState<"personal" | "uber" | "">("");
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [inventoryAgreed, setInventoryAgreed] = useState(false);
  const cashBankStart = "100";
  const [loadingTemplate, setLoadingTemplate] = useState(true);
  const [clocking, setClocking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoadingTemplate(true);
      setInventoryAgreed(false);
      try {
        const token = await getToken();
        const res = await fetch(`/api/shifts/inventory-template?box=${encodeURIComponent(boxAssignmentId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (cancelled) return;
        if (res.ok) {
          const data = await res.json();
          const rows = safeArray<TemplateRow>(data.template);
          const safeBoxes = safeArray<CsrBoxOption>(data.boxes);
          const boxOptions: CsrBoxOption[] = safeBoxes.length > 0 ? safeBoxes : CLOCK_IN_DEFAULT_BOXES;
          setTemplate(rows);
          setBoxes(boxOptions);
          const nextShiftLocations = safeArray<ShiftLocationOption>(data.shiftLocationOptions);
          const nextDeliveryOptions = safeArray<DeliveryOption>(data.deliveryOptions);
          setShiftLocations(nextShiftLocations);
          setDeliveryOptions(nextDeliveryOptions);
          setPrinterNetworkConfig(data.printerNetworkConfig ?? null);
          setBoxAssignmentId(prev => boxOptions.some(box => box.id === prev) ? prev : (boxOptions[0]?.id ?? "sales-box-1"));
          setShiftLocationId(prev => nextShiftLocations.some(location => location.id === prev) ? prev : (nextShiftLocations[0]?.id ?? boxOptions[0]?.id ?? "sales-box-1"));
          setDeliveryOptionId(prev => nextDeliveryOptions.some(option => option.id === prev) ? prev : (nextDeliveryOptions[0]?.id ?? "pickup"));
          const defaults: Record<number, string> = {};
          for (const row of rows) {
            if (row.rowType === "item" || row.rowType === "cash") {
              defaults[row.id] = String(row.startingQuantityDefault ?? 0);
            }
          }
          setQuantities(defaults);
        } else if (res.status === 403) {
          setError("Access denied — your account doesn't have CSR shift access yet. Ask an admin to open Admin → Users, find your account, and set your role to \"Customer Service Rep\".");
        } else {
          setError(`Failed to load inventory template (${res.status}). Please refresh or contact support.`);
        }
      } catch {
        setError("Could not reach the server. Check your connection and try again.");
      }
      if (!cancelled) setLoadingTemplate(false);
    }
    void load();
    return () => { cancelled = true; };
  }, [getToken, boxAssignmentId]);

  const mandatoryChecksComplete = wifiReady && printerReady && locationReady;
  const safeApprovedSsids = safeArray<string>(printerNetworkConfig?.approvedSsids);

  const handleSubmit = async () => {
    if (!mandatoryChecksComplete) {
      setError("Confirm WiFi, printer, and pickup/location before clocking in.");
      return;
    }
    if (deliveryMode !== "personal" && deliveryMode !== "uber") {
      setError("Choose personal delivery or Uber delivery for this shift.");
      return;
    }
    if (!inventoryAgreed) {
      setError("Confirm the box amounts before starting. You are responsible for any discrepancy.");
      return;
    }
    setClocking(true);
    setError(null);
    try {
      const snapshot: InventorySnapshot[] = template
        .filter(r => r.rowType === "item" || r.rowType === "cash")
        .map(r => ({
          templateItemId: r.id,
          quantityStart: parseFloat(quantities[r.id] ?? "0") || 0,
        }));
      await onClockIn(snapshot, parseFloat(cashBankStart) || 0, {
        boxAssignmentId,
        shiftLocationId,
        deliveryOptionId,
        wifiReady,
        printerReady,
        locationReady,
        csrDeliveryOptIn: deliveryMode === "personal",
        deliveryMode,
        wifiSsid: wifiSsid.trim(),
        pickupNote: pickupNote.trim(),
        inventoryConfirmed: true,
      });
    } catch (err) {
      setError((err as Error).message ?? "Clock-in failed. Please try again.");
    } finally {
      setClocking(false);
    }
  };

  if (loadingTemplate) {
    return (
      <div className="glass-card rounded-2xl p-6 flex items-center justify-center gap-3 border border-primary/20">
        <Loader2 size={16} className="animate-spin text-primary" />
        <span className="text-sm text-muted-foreground">Loading inventory template…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="glass-card rounded-2xl p-6 border border-red-500/20 text-center text-sm text-red-400">
        {error}
      </div>
    );
  }

  const sections: { name: string; items: TemplateRow[] }[] = [];
  let currentSection: { name: string; items: TemplateRow[] } | null = null;
  for (const row of template) {
    if (row.rowType === "section") {
      currentSection = { name: row.sectionName ?? row.itemName ?? "", items: [] };
      sections.push(currentSection);
    } else if (row.rowType === "spacer") {
      currentSection = null;
    } else if (row.rowType === "item" || row.rowType === "cash") {
      const targetSection = row.rowType === "item" ? (row.sectionName ?? "") : "";
      if (!currentSection || currentSection.name !== targetSection) {
        currentSection = { name: targetSection, items: [] };
        sections.push(currentSection);
      }
      currentSection.items.push(row);
    }
  }

  return (
    <div className="glass-card rounded-2xl overflow-hidden border border-primary/20">
      <div className="px-6 py-5 border-b border-border/40 flex items-center gap-3">
        <div className="w-9 h-9 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center">
          <Activity size={16} className="text-primary" />
        </div>
        <div>
          <div className="text-sm font-bold">Start Your Shift</div>
          <div className="text-xs text-muted-foreground">The amounts are the current inventory in the box you assign. Confirm them before you start.</div>
        </div>
      </div>

      <div className="px-6 py-4 border-b border-border/40">
        <div className="text-[10px] font-bold text-primary uppercase tracking-widest mb-3 flex items-center gap-1.5">
          <Boxes size={11} />
          Box Assignment & Setup
        </div>
        <div className="grid gap-3 md:grid-cols-3 md:items-end">
          <label className="block">
            <span className="text-xs text-muted-foreground mb-1 block">Assigned sales box</span>
            <select
              value={boxAssignmentId}
              onChange={e => setBoxAssignmentId(e.target.value)}
              className="h-9 w-full rounded-xl border border-border/50 bg-background/50 px-3 text-sm font-medium"
              data-testid="select-box-assignment"
            >
              {boxes.map(box => <option key={box.id} value={box.id}>{box.label}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground mb-1 block">Shift location</span>
            <select
              value={shiftLocationId}
              onChange={e => {
                const nextLocationId = e.target.value;
                setShiftLocationId(nextLocationId);
                const location = shiftLocations.find(option => option.id === nextLocationId);
                if (location?.deliveryOptionId) setDeliveryOptionId(location.deliveryOptionId);
                if (boxes.some(box => box.id === nextLocationId)) setBoxAssignmentId(nextLocationId);
              }}
              className="h-9 w-full rounded-xl border border-border/50 bg-background/50 px-3 text-sm font-medium"
              data-testid="select-shift-location"
            >
              {(shiftLocations.length > 0 ? shiftLocations : boxes).map(location => (
                <option key={location.id} value={location.id}>{location.label}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground mb-1 block">Delivery option</span>
            <select
              value={deliveryOptionId}
              onChange={e => setDeliveryOptionId(e.target.value)}
              className="h-9 w-full rounded-xl border border-border/50 bg-background/50 px-3 text-sm font-medium"
              data-testid="select-delivery-option"
            >
              {(deliveryOptions.length > 0 ? deliveryOptions : [{ id: "pickup", label: "Customer Pickup" }]).map(option => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </label>
          {/* WiFi SSID entry with auto-validation */}
          <div className="md:col-span-3 space-y-2">
            <span className="text-xs text-muted-foreground block">Wi-Fi Network (SSID)</span>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  list="approved-ssids-list"
                  value={wifiSsid}
                  onChange={e => {
                    setWifiSsid(e.target.value);
                    const match = safeApprovedSsids.some(s => s.toLowerCase() === e.target.value.trim().toLowerCase());
                    setWifiReady(match);
                  }}
                  placeholder={printerNetworkConfig?.ssid || "Enter Wi-Fi network name (SSID)"}
                  className="h-9 w-full rounded-xl border border-border/50 bg-background/50 px-3 text-sm font-mono"
                  data-testid="input-wifi-ssid"
                />
                {safeApprovedSsids.length > 0 && (
                  <datalist id="approved-ssids-list">
                    {safeApprovedSsids.map((s, i) => <option key={i} value={s} />)}
                  </datalist>
                )}
              </div>
              {wifiSsid.trim() && (
                <span className={`shrink-0 text-[11px] font-semibold px-2 py-1 rounded-lg ${wifiReady ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30" : "bg-amber-500/10 text-amber-400 border border-amber-500/30"}`}>
                  {wifiReady ? "✓ Approved" : "⚠ Unrecognized"}
                </span>
              )}
            </div>
            {!wifiReady && wifiSsid.trim() && safeApprovedSsids.length > 0 && (
              <div className="text-[11px] text-amber-400/80">SSID not in the approved list. Confirm your network then proceed — or ask an admin to add it.</div>
            )}
          </div>

          <div className="md:col-span-3 grid gap-3 md:grid-cols-3 md:items-center">
            <SetupCheck label="I confirm pickup/location is set" checked={locationReady} onChange={setLocationReady} />
            <SetupCheck label="I confirm WiFi is working" checked={wifiReady} onChange={setWifiReady} />
            <SetupCheck label="I confirm printer is available" checked={printerReady} onChange={setPrinterReady} />
          </div>

          <div className="md:col-span-3 rounded-xl border border-border/40 bg-primary/5 px-4 py-3 space-y-2">
            <div className="text-xs font-semibold">How will deliveries be handled this shift?</div>
            <div className="text-[11px] text-muted-foreground">Customers only choose pickup or delivery. This choice decides who delivers, and the delivery price still comes from the courier quote. Personal delivery earns 80% of that fee.</div>
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="radio" name="shift-delivery-mode" value="personal" checked={deliveryMode === "personal"} onChange={() => setDeliveryMode("personal")} className="mt-0.5 size-4 accent-primary" data-testid="radio-delivery-personal" />
              <span className="text-xs">I'll personally deliver. I earn 80% of the delivery fee.</span>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <input type="radio" name="shift-delivery-mode" value="uber" checked={deliveryMode === "uber"} onChange={() => setDeliveryMode("uber")} className="mt-0.5 size-4 accent-primary" data-testid="radio-delivery-uber" />
              <span className="text-xs">Uber delivers this shift.</span>
            </label>
          </div>

          {/* Custom pickup note */}
          <div className="md:col-span-3 space-y-1">
            <span className="text-xs text-muted-foreground block">Custom pickup note <span className="text-muted-foreground/50">(optional — shown to customers on pickup)</span></span>
            <textarea
              value={pickupNote}
              onChange={e => setPickupNote(e.target.value)}
              placeholder="e.g. Pull around to the side door, call when here…"
              rows={2}
              className="w-full rounded-xl border border-border/50 bg-background/50 px-3 py-2 text-sm resize-none"
              data-testid="textarea-pickup-note"
            />
          </div>


        </div>
      </div>

      {/* Cash bank start — prominent */}
      <div className="px-6 py-4 border-b border-border/40 bg-emerald-500/[0.03]">
        <div className="text-[10px] font-bold text-emerald-400 uppercase tracking-widest mb-3 flex items-center gap-1.5">
          <Banknote size={11} />
          Starting Cash Bank
        </div>
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <div className="text-xs text-muted-foreground mb-1">Checking out this box accepts responsibility for its fixed $100 opening bank.</div>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-emerald-400">$</span>
            <span className="font-mono font-bold text-emerald-400" data-testid="text-box-opening-bank">100.00</span>
          </div>
        </div>
      </div>

      {/* Inventory list */}
      <div className="divide-y divide-border/20">
        <div className="flex items-center justify-between px-6 py-2 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
          <span>Item</span>
          <span>On hand</span>
        </div>
        {sections.length === 0 && (
          <div className="px-6 py-8 text-center text-sm text-muted-foreground">
            No Alavont inventory rows are available for clock-in. Ask a supervisor to import or seed the Alavont catalog inventory.
          </div>
        )}
        {sections.map((section, si) => (
          <div key={si}>
            {section.name && (
              <div className="px-6 py-2 bg-muted/15 text-[10px] font-bold text-muted-foreground uppercase tracking-widest">
                {section.name}
              </div>
            )}
            <div className="divide-y divide-border/10">
              {section.items.map(row => (
                <div key={row.id} className="flex items-center gap-3 px-6 py-2.5">
                  <div className="flex-1 text-sm font-medium truncate">{row.itemName}</div>
                  {row.menuPrice != null && (
                    <div className="text-[10px] text-muted-foreground shrink-0 text-right w-16 font-mono">
                      <span className="text-[9px] text-muted-foreground/50 block uppercase tracking-wider">Menu</span>
                      ${row.menuPrice.toFixed(2)}
                    </div>
                  )}
                  {row.payoutPrice != null && (
                    <div className="text-[10px] text-emerald-400/80 shrink-0 text-right w-16 font-mono">
                      <span className="text-[9px] text-muted-foreground/50 block uppercase tracking-wider">Sale</span>
                      ${row.payoutPrice.toFixed(2)}
                    </div>
                  )}
                  <div className="text-[10px] text-muted-foreground shrink-0 w-8 text-center">
                    {row.unitType}
                  </div>
                  <div className="h-8 w-24 rounded-xl border border-border/50 bg-background px-2 text-right text-sm font-mono leading-8 text-foreground" data-testid={`opening-qty-${row.id}`}>
                    {quantities[row.id] ?? "0"}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="px-6 py-5 border-t border-border/40 space-y-3">
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" checked={inventoryAgreed} onChange={event => setInventoryAgreed(event.target.checked)} className="mt-1 size-4 accent-primary" data-testid="checkbox-inventory-agreement" />
          <span>I agree these amounts are the current inventory in this box. I am responsible for any discrepancy.</span>
        </label>
        <Button
          className="w-full rounded-xl h-10 font-bold text-sm shadow-lg shadow-primary/20"
          onClick={handleSubmit}
          disabled={clocking || !mandatoryChecksComplete || !inventoryAgreed || (deliveryMode !== "personal" && deliveryMode !== "uber")}
          data-testid="button-clock-in"
        >
          <LogIn size={15} className="mr-2" />
          {clocking ? "Starting Shift…" : "Start Shift"}
        </Button>
      </div>
    </div>
  );
}

function SetupCheck({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 rounded-xl border border-border/40 bg-background/30 px-3 py-2 text-xs font-semibold">
      <input
        type="checkbox"
        checked={checked}
        onChange={e => onChange(e.target.checked)}
        className="h-4 w-4"
      />
      {label}
    </label>
  );
}

// ─── Clock-Out Modal ──────────────────────────────────────────────────────────
// Collects ending physical inventory counts + actual cash in box before finalizing.

function ClockOutModal({ shift, onConfirm, onCancel }: {
  shift: ActiveShift;
  onConfirm: (data: { endingInventory: { shiftInventoryItemId: number; quantityEndActual: number }[]; cashBankEnd: number }) => Promise<void>;
  onCancel: () => void;
}) {
  // Pre-populate actual counts with computed expected values
  const initialCounts: Record<number, string> = {};
  const shiftInventory = safeArray<EnrichedItem>(shift.inventory);
  const shiftStats = {
    ...emptyShiftStats(),
    ...(shift.stats ?? {}),
    byItem: safeArray<ShiftStats["byItem"][number]>(shift.stats?.byItem),
    byCustomer: safeArray<ShiftStats["byCustomer"][number]>(shift.stats?.byCustomer),
  };
  for (const item of shiftInventory) {
    if (item.rowType === "item") {
      initialCounts[item.id] = String(expectedEndingQuantity(item));
    }
  }

  const expectedCash = (shift.cashBankStart ?? 0) + (shift.accountableCash ?? shiftStats.cashSales ?? 0);

  const [actualCounts, setActualCounts] = useState<Record<number, string>>(initialCounts);
  const [cashBankEnd, setCashBankEnd] = useState(expectedCash.toFixed(2));
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      const endingInventory = shiftInventory
        .filter(i => i.rowType === "item")
        .map(i => ({
          shiftInventoryItemId: i.id,
          quantityEndActual: parseFloat(actualCounts[i.id] ?? "0") || 0,
        }));
      await onConfirm({ endingInventory, cashBankEnd: parseFloat(cashBankEnd) || 0 });
    } finally {
      setSubmitting(false);
    }
  };

  // Group items by section for display
  const sections: { name: string; items: EnrichedItem[] }[] = [];
  let currentSection: { name: string; items: EnrichedItem[] } | null = null;
  for (const item of shiftInventory) {
    if (item.rowType === "section") {
      currentSection = { name: item.sectionName ?? item.itemName, items: [] };
      sections.push(currentSection);
    } else if (item.rowType === "spacer") {
      currentSection = null;
    } else if (item.rowType === "item") {
      if (!currentSection) {
        currentSection = { name: "", items: [] };
        sections.push(currentSection);
      }
      currentSection.items.push(item);
    }
  }

  const cashActual = parseFloat(cashBankEnd) || 0;
  const cashDisc = expectedCash - cashActual;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="glass-card rounded-2xl w-full max-w-2xl max-h-[92vh] overflow-y-auto border border-orange-500/20">
        {/* Header */}
        <div className="px-6 py-5 border-b border-border/40 flex items-center justify-between sticky top-0 bg-background/90 backdrop-blur-md z-10">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-orange-500/10 border border-orange-500/20 flex items-center justify-center">
              <LogOut size={16} className="text-orange-400" />
            </div>
            <div>
              <div className="text-sm font-bold">End of Shift — Count Inventory</div>
              <div className="text-xs text-muted-foreground">Enter actual counts to calculate discrepancies</div>
            </div>
          </div>
          <button onClick={onCancel} className="text-muted-foreground hover:text-foreground transition-colors">
            <X size={18} />
          </button>
        </div>

        <div className="px-6 py-5 space-y-6">
          {/* Cash bank reconciliation */}
          <div className="rounded-xl border border-emerald-500/20 overflow-hidden">
            <div className="px-4 py-3 bg-emerald-500/[0.06] border-b border-emerald-500/15 flex items-center gap-2">
              <Banknote size={13} className="text-emerald-400" />
              <span className="text-xs font-bold text-emerald-400 uppercase tracking-widest">Cash Bank</span>
            </div>
            <div className="divide-y divide-border/20">
              <div className="grid grid-cols-3 px-4 py-3 text-xs text-muted-foreground">
                <span>Starting Cash</span>
                <span>+ Cash Sales</span>
                <span className="font-bold text-emerald-400">= Expected Total</span>
              </div>
              <div className="grid grid-cols-3 px-4 py-3 font-mono font-bold text-sm">
                <span>{fmtMoney(shift.cashBankStart ?? 0)}</span>
                <span className="text-emerald-400">+{fmtMoney(shiftStats.cashSales ?? 0)}</span>
                <span className="text-emerald-400">{fmtMoney(expectedCash)}</span>
              </div>
              <div className="px-4 py-3 flex items-center gap-4">
                <div className="flex-1">
                  <div className="text-xs font-semibold mb-1">Actual Cash Counted</div>
                  <div className="text-xs text-muted-foreground">Count all cash in the box right now</div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold">$</span>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={cashBankEnd}
                    onChange={e => setCashBankEnd(e.target.value)}
                    className="h-9 w-32 text-right font-mono font-bold rounded-xl bg-background/50 border-emerald-500/30 text-emerald-400"
                  />
                </div>
              </div>
              {Math.abs(cashDisc) > 0.005 && (
                <div className={`px-4 py-2.5 flex items-center gap-2 ${cashDisc > 0 ? "bg-red-500/5" : "bg-emerald-500/5"}`}>
                  <AlertTriangle size={12} className={cashDisc > 0 ? "text-red-400" : "text-emerald-400"} />
                  <span className={`text-xs font-bold ${cashDisc > 0 ? "text-red-400" : "text-emerald-400"}`}>
                    Cash discrepancy: {cashDisc > 0 ? `-${fmtMoney(cashDisc)}` : `+${fmtMoney(Math.abs(cashDisc))}`}
                    {cashDisc > 0 ? " (short)" : " (over)"}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Inventory counts */}
          <div>
            <div className="text-[10px] font-bold text-muted-foreground/70 uppercase tracking-widest mb-3">
              Ending Inventory — Enter Physical Counts
            </div>
            <div className="rounded-xl border border-border/30 overflow-hidden">
              {/* Header */}
              <div className="grid grid-cols-[1fr_72px_72px_80px] px-4 py-2 bg-muted/10 text-[10px] font-semibold text-muted-foreground uppercase tracking-widest border-b border-border/20">
                <span>Item</span>
                <span className="text-right">Start</span>
                <span className="text-right">Sold</span>
                <span className="text-right">Actual #</span>
              </div>
              {sections.map((section, si) => (
                <div key={si}>
                  {section.name && (
                    <div className="px-4 py-1.5 bg-muted/20 text-[10px] font-bold text-muted-foreground uppercase tracking-wider border-t border-border/20">
                      {section.name}
                    </div>
                  )}
                  {section.items.map(item => {
                    const expected = expectedEndingQuantity(item);
                    const actual = parseFloat(actualCounts[item.id] ?? String(expected));
                    const disc = expected - actual;
                    const hasDisc = Math.abs(disc) > 0.001;
                    return (
                      <div key={item.id} className={`grid grid-cols-[1fr_72px_72px_80px] items-center px-4 py-2.5 border-t border-border/15 ${hasDisc && disc > 0 ? "bg-red-500/5" : ""}`}>
                        <div className="text-sm font-medium truncate pr-2 flex items-center gap-1.5">
                          {hasDisc && disc > 0 && <AlertTriangle size={10} className="text-red-400 shrink-0" />}
                          {item.itemName}
                          {hasDisc && (
                            <span className={`text-[10px] font-mono ml-1 ${disc > 0 ? "text-red-400" : "text-emerald-400"}`}>
                              ({disc > 0 ? `-${disc}` : `+${Math.abs(disc)}`})
                            </span>
                          )}
                        </div>
                        <div className="text-sm font-mono text-right text-muted-foreground">{fmtQty(item.quantityStart, item.unitType)}</div>
                        <div className="text-sm font-mono text-right text-orange-400">{fmtQty(item.quantitySold, item.unitType)}</div>
                        <div className="flex justify-end">
                          <Input
                            type="number"
                            min="0"
                            step={item.unitType === "G" ? "0.1" : "1"}
                            value={actualCounts[item.id] ?? String(expected)}
                            onChange={e => setActualCounts(prev => ({ ...prev, [item.id]: e.target.value }))}
                            className={`h-7 w-20 text-right text-xs font-mono rounded-lg bg-background/50 ${hasDisc && disc > 0 ? "border-red-500/40 text-red-400" : "border-border/50"}`}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="px-6 pb-6 flex gap-3">
          <Button variant="outline" className="flex-1 rounded-xl border-border/50" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
          <Button
            className="flex-1 rounded-xl bg-orange-500 hover:bg-orange-600 text-white font-bold shadow-lg shadow-orange-500/20"
            onClick={handleSubmit}
            disabled={submitting}
            data-testid="button-clock-out"
          >
            <LogOut size={14} className="mr-2" />
            {submitting ? "Ending Shift…" : "Submit & End Shift"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─── Shift Summary Modal ──────────────────────────────────────────────────────

type SummaryData = {
  stats: ShiftStats;
  cashBankStart: number;
  cashBankEnd: number | null;
  expectedCashBank: number;
  cashDiscrepancy: number | null;
  reportedInventoryDifference?: number;
  differenceAmount?: number;
  inventorySummary: {
    itemName: string;
    sectionName: string | null;
    rowType: string;
    unitType: string;
    quantityStart: number;
    quantitySold: number;
    quantityEnd: number;
    quantityEndActual: number | null;
    discrepancy: number | null;
    isFlagged: boolean;
  }[];
  clockedInAt: string;
  clockedOutAt: string;
};

function normalizeSummaryData(raw: Partial<SummaryData> | null | undefined): SummaryData | null {
  if (!raw) return null;
  const stats = raw.stats ?? emptyShiftStats();
  return {
    stats: {
      ...emptyShiftStats(),
      ...stats,
      paymentTotals: stats.paymentTotals ?? {},
      byItem: safeArray<ShiftStats["byItem"][number]>(stats.byItem),
      byCustomer: safeArray<ShiftStats["byCustomer"][number]>(stats.byCustomer),
    },
    cashBankStart: Number(raw.cashBankStart ?? 0),
    cashBankEnd: raw.cashBankEnd ?? null,
    expectedCashBank: Number(raw.expectedCashBank ?? 0),
    cashDiscrepancy: raw.cashDiscrepancy ?? null,
    reportedInventoryDifference: raw.reportedInventoryDifference,
    differenceAmount: raw.differenceAmount,
    inventorySummary: safeArray<SummaryData["inventorySummary"][number]>(raw.inventorySummary),
    clockedInAt: raw.clockedInAt ?? new Date().toISOString(),
    clockedOutAt: raw.clockedOutAt ?? new Date().toISOString(),
  };
}

function ShiftSummaryModal({ summary, onClose }: {
  summary: SummaryData | null;
  onClose: () => void;
}) {
  if (!summary) return null;

  const duration = summary.clockedOutAt && summary.clockedInAt
    ? Math.round((new Date(summary.clockedOutAt).getTime() - new Date(summary.clockedInAt).getTime()) / 60000)
    : 0;

  const safeInventorySummary = safeArray<SummaryData["inventorySummary"][number]>(summary.inventorySummary);
  const safeSummaryStats = {
    ...emptyShiftStats(),
    ...(summary.stats ?? {}),
    byItem: safeArray<ShiftStats["byItem"][number]>(summary.stats?.byItem),
    byCustomer: safeArray<ShiftStats["byCustomer"][number]>(summary.stats?.byCustomer),
  };
  const flaggedItems = safeInventorySummary.filter(i => i.isFlagged);
  const hasCashDisc = summary.cashDiscrepancy != null && Math.abs(summary.cashDiscrepancy) > 0.005;
  const hasProblems = flaggedItems.length > 0 || hasCashDisc;
  const hasActualCounts = safeInventorySummary.some(i => i.rowType === "item" && i.quantityEndActual != null);
  const paymentTotals = safeSummaryStats.paymentTotals ?? {};
  const paypalSales = paymentTotals.paypal ?? 0;
  const paypalCardSales = paymentTotals.paypal_card ?? 0;
  const customerCreditSales = paymentTotals.customer_credit ?? 0;
  const splitSales = paymentTotals.split ?? 0;
  const differenceAmount = summary.differenceAmount ?? safeSummaryStats.totalRevenue;


  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <div className="glass-card rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto border border-emerald-500/20">
        {/* Header */}
        <div className="px-6 py-5 border-b border-border/40 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
              <CheckCircle2 size={16} className="text-emerald-400" />
            </div>
            <div>
              <div className="text-sm font-bold">Shift Complete</div>
              <div className="text-xs text-muted-foreground">{duration} min · {safeSummaryStats.orderCount} orders</div>
            </div>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors">
            <X size={18} />
          </button>
        </div>

        <div className="px-6 py-5 space-y-6">
          {/* Problems banner */}
          {hasProblems && (
            <div className="flex items-start gap-3 p-3 rounded-xl bg-red-500/10 border border-red-500/20">
              <AlertTriangle size={15} className="text-red-400 shrink-0 mt-0.5" />
              <div>
                <div className="text-xs font-bold text-red-400 mb-1">Discrepancies Found — Report to Admin</div>
                <ul className="text-xs text-muted-foreground space-y-0.5">
                  {hasCashDisc && (
                    <li>
                      Cash bank: expected {fmtMoney(summary.expectedCashBank)}, counted {fmtMoney(summary.cashBankEnd ?? 0)} ({summary.cashDiscrepancy! > 0 ? "short" : "over"} {fmtMoney(Math.abs(summary.cashDiscrepancy!))})
                    </li>
                  )}
                  {flaggedItems.map(i => (
                    <li key={i.itemName}>
                      {i.itemName}: expected {fmtQty(i.quantityEnd, i.unitType)}{i.quantityEndActual != null ? `, counted ${fmtQty(i.quantityEndActual, i.unitType)}` : " ended below zero"}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {/* Revenue totals */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="glass-card rounded-xl p-3 border-emerald-500/15 bg-emerald-500/5">
              <div className="text-[10px] font-semibold text-emerald-400 uppercase tracking-widest mb-1">Total Sales</div>
              <div className="text-xl font-bold text-emerald-400">{fmtMoney(safeSummaryStats.totalRevenue)}</div>
            </div>
            <div className="glass-card rounded-xl p-3">
              <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 flex items-center gap-1"><Banknote size={9} />Cash</div>
              <div className="text-xl font-bold">{fmtMoney(safeSummaryStats.cashSales)}</div>
            </div>
            <div className="glass-card rounded-xl p-3">
              <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 flex items-center gap-1"><CreditCard size={9} />Card</div>
              <div className="text-xl font-bold">{fmtMoney(safeSummaryStats.cardSales)}</div>
            </div>
            <div className="glass-card rounded-xl p-3">
              <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1">Orders</div>
              <div className="text-xl font-bold">{safeSummaryStats.orderCount}</div>
            </div>
          </div>

          {/* Payment method totals */}
          <div className="rounded-xl border border-border/30 overflow-hidden">
            <div className="px-4 py-2.5 bg-muted/10 text-[10px] font-bold text-muted-foreground uppercase tracking-widest border-b border-border/20 flex items-center gap-1.5">
              Payment Method Totals
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-border/20 text-sm">
              <PaymentStat label="PayPal" amount={paypalSales} />
              <PaymentStat label="PayPal Card" amount={paypalCardSales} />
              <PaymentStat label="Customer Credit" amount={customerCreditSales} />
              <PaymentStat label="Split tender" amount={splitSales} />
            </div>
          </div>

          {/* Cash bank reconciliation */}
          <div className="rounded-xl border border-border/30 overflow-hidden">
            <div className="px-4 py-2.5 bg-muted/10 text-[10px] font-bold text-muted-foreground uppercase tracking-widest border-b border-border/20 flex items-center gap-1.5">
              <Banknote size={10} />
              Cash Bank Reconciliation
            </div>
            <div className="divide-y divide-border/20 text-sm">
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-muted-foreground">Starting Cash Bank</span>
                <span className="font-mono">{fmtMoney(summary.cashBankStart)}</span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-muted-foreground">+ Cash Sales</span>
                <span className="font-mono text-emerald-400">+{fmtMoney(safeSummaryStats.cashSales)}</span>
              </div>
              <div className="flex justify-between px-4 py-2.5 font-bold">
                <span>Expected Bank Total</span>
                <span className="font-mono text-emerald-400">{fmtMoney(summary.expectedCashBank)}</span>
              </div>
              <div className="flex justify-between px-4 py-2.5">
                <span className="text-muted-foreground">Difference / Total Sales</span>
                <span className="font-mono">{fmtMoney(differenceAmount)}</span>
              </div>
              {summary.cashBankEnd != null && (
                <div className="flex justify-between px-4 py-2.5">
                  <span className="text-muted-foreground">Actual Cash Counted</span>
                  <span className="font-mono">{fmtMoney(summary.cashBankEnd)}</span>
                </div>
              )}
              {hasCashDisc && (
                <div className={`flex justify-between px-4 py-2.5 font-bold ${summary.cashDiscrepancy! > 0 ? "bg-red-500/5 text-red-400" : "bg-emerald-500/5 text-emerald-400"}`}>
                  <span>Cash Discrepancy</span>
                  <span className="font-mono">
                    {summary.cashDiscrepancy! > 0 ? "-" : "+"}{fmtMoney(Math.abs(summary.cashDiscrepancy!))}
                    {summary.cashDiscrepancy! > 0 ? " (short)" : " (over)"}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Items sold */}
          {safeSummaryStats.byItem.length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-muted-foreground/70 uppercase tracking-widest mb-3">Items Sold</div>
              <div className="divide-y divide-border/30 rounded-xl overflow-hidden border border-border/30">
                {safeSummaryStats.byItem.map(item => (
                  <div key={item.catalogItemId} className="flex justify-between items-center px-4 py-3">
                    <div className="text-sm font-medium">{item.name}</div>
                    <div className="text-right">
                      <div className="text-sm font-bold font-mono">{item.qtySold} units</div>
                      <div className="text-xs text-emerald-400">{fmtMoney(item.revenue)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* By customer */}
          {safeSummaryStats.byCustomer.length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-muted-foreground/70 uppercase tracking-widest mb-3">By Customer</div>
              <div className="divide-y divide-border/30 rounded-xl overflow-hidden border border-border/30">
                {safeSummaryStats.byCustomer.map(c => (
                  <div key={c.customerId} className="flex justify-between items-center px-4 py-3">
                    <div>
                      <div className="text-sm font-medium">{c.name}</div>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span>{c.orderCount} order{c.orderCount !== 1 ? "s" : ""}</span>
                        <span className={`px-1.5 py-0.5 rounded font-mono text-[10px] border ${c.paymentMethod === "card" ? "bg-blue-500/10 text-blue-400 border-blue-500/20" : c.paymentMethod === "comp" ? "bg-purple-500/10 text-purple-400 border-purple-500/20" : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"}`}>
                          {c.paymentMethod ?? "cash"}
                        </span>
                      </div>
                    </div>
                    <div className="text-sm font-bold font-mono">{fmtMoney(c.total)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Inventory reconciliation */}
          {safeInventorySummary.filter(i => i.rowType === "item" || i.rowType === "section").length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-muted-foreground/70 uppercase tracking-widest mb-3">Inventory Reconciliation</div>
              <div className="rounded-xl overflow-hidden border border-border/30">
                <div className={`grid gap-0 px-4 py-2 bg-muted/10 text-[10px] font-semibold text-muted-foreground uppercase tracking-widest border-b border-border/20 ${hasActualCounts ? "grid-cols-[1fr_52px_52px_60px_60px_52px]" : "grid-cols-[1fr_52px_52px_60px]"}`}>
                  <span>Item</span>
                  <span className="text-right">Start</span>
                  <span className="text-right">Sold</span>
                  <span className="text-right">Expected</span>
                  {hasActualCounts && <><span className="text-right">Actual</span><span className="text-right">Diff</span></>}
                </div>
                {safeInventorySummary.map((item, i) => {
                  if (item.rowType === "section") {
                    return (
                      <div key={i} className="px-4 py-1.5 bg-muted/20 text-[10px] font-bold text-muted-foreground uppercase tracking-wider border-t border-border/20">
                        {item.itemName}
                      </div>
                    );
                  }
                  if (item.rowType === "spacer") return null;
                  const disc = item.discrepancy;
                  const hasDisc = disc != null && Math.abs(disc) > 0.001;
                  return (
                    <div key={i} className={`gap-0 px-4 py-3 border-t border-border/15 ${item.isFlagged ? "bg-red-500/5" : ""} ${hasActualCounts ? "grid grid-cols-[1fr_52px_52px_60px_60px_52px]" : "grid grid-cols-[1fr_52px_52px_60px]"}`}>
                      <div className="text-sm font-medium truncate pr-2 flex items-center gap-1.5">
                        {item.isFlagged && <AlertTriangle size={11} className="text-red-400 shrink-0" />}
                        {item.itemName}
                      </div>
                      <div className="text-sm font-mono text-right text-muted-foreground">{fmtQty(item.quantityStart, item.unitType)}</div>
                      <div className="text-sm font-mono text-right text-orange-400">{fmtQty(item.quantitySold, item.unitType)}</div>
                      <div className={`text-sm font-bold font-mono text-right ${item.isFlagged ? "text-red-400" : item.quantityEnd <= 0 ? "text-orange-400" : "text-emerald-400"}`}>
                        {fmtQty(item.quantityEnd, item.unitType)}
                      </div>
                      {hasActualCounts && (
                        <>
                          <div className={`text-sm font-mono text-right ${item.quantityEndActual == null ? "text-muted-foreground/40" : hasDisc && disc! > 0 ? "text-red-400" : "text-foreground"}`}>
                            {item.quantityEndActual != null ? fmtQty(item.quantityEndActual, item.unitType) : "—"}
                          </div>
                          <div className={`text-xs font-mono text-right font-bold ${!hasDisc ? "text-muted-foreground/30" : disc! > 0 ? "text-red-400" : "text-emerald-400"}`}>
                            {!hasDisc ? "✓" : disc! > 0 ? `-${fmtQty(Math.abs(disc!), item.unitType)}` : `+${fmtQty(Math.abs(disc!), item.unitType)}`}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="px-6 pb-6">
          <Button className="w-full rounded-xl" onClick={onClose}>
            Close Summary
          </Button>
        </div>
      </div>
    </div>
  );
}

function PaymentStat({ label, amount }: { label: string; amount: number }) {
  return (
    <div className="bg-background/50 px-3 py-2.5">
      <div className="text-[10px] text-muted-foreground uppercase tracking-wider">{label}</div>
      <div className="font-mono font-semibold">{fmtMoney(amount)}</div>
    </div>
  );
}

// ─── Active Shift Panel ───────────────────────────────────────────────────────

function ActiveShiftPanel({ shift, onClockOut, onDeliveryMode }: { shift: ActiveShift; onClockOut: () => void; onDeliveryMode: (mode: "personal" | "uber") => Promise<void> }) {
  const shiftInventory = safeArray<EnrichedItem>(shift.inventory);
  const shiftStats = {
    ...emptyShiftStats(),
    ...(shift.stats ?? {}),
    byItem: safeArray<ShiftStats["byItem"][number]>(shift.stats?.byItem),
    byCustomer: safeArray<ShiftStats["byCustomer"][number]>(shift.stats?.byCustomer),
  };
  const clockedInAtMs = new Date(shift.clockedInAt ?? Date.now()).getTime();
  const duration = Math.max(0, Math.round((Date.now() - (Number.isNaN(clockedInAtMs) ? Date.now() : clockedInAtMs)) / 60000));
  const [tab, setTab] = useState<"overview" | "customers" | "inventory">("overview");

  const sections: { name: string; items: EnrichedItem[] }[] = [];
  let currentSection: { name: string; items: EnrichedItem[] } | null = null;
  for (const item of shiftInventory) {
    if (item.rowType === "section") {
      currentSection = { name: item.sectionName ?? item.itemName, items: [] };
      sections.push(currentSection);
    } else if (item.rowType === "spacer") {
      currentSection = null;
    } else if (item.rowType === "item" || item.rowType === "cash") {
      const targetSection = item.rowType === "item" ? (item.sectionName ?? "") : "";
      if (!currentSection || currentSection.name !== targetSection) {
        currentSection = { name: targetSection, items: [] };
        sections.push(currentSection);
      }
      currentSection.items.push(item);
    }
  }

  const flagCount = shiftInventory.filter(i => i.isFlagged).length;

  return (
    <div className="glass-card rounded-2xl overflow-hidden border border-emerald-500/20 bg-emerald-500/[0.02]">
      {/* Header */}
      <div className="px-6 py-4 border-b border-border/40 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="relative">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
              <Activity size={16} className="text-emerald-400" />
            </div>
            <div className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-emerald-400 rounded-full border-2 border-background animate-pulse" />
          </div>
          <div>
            <div className="text-sm font-bold text-emerald-400">Shift Active</div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Clock size={10} />
              {duration} min
              {shift.boxAssignmentId && (
                <>
                  <span className="opacity-40">·</span>
                  <Boxes size={10} />
                  <span>{shift.boxAssignmentId.replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase())}</span>
                </>
              )}
              {shift.ipAddress && (
                <>
                  <span className="opacity-40">·</span>
                  <Wifi size={10} />
                  <span className="font-mono">{shift.ipAddress}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="border-red-500/40 text-red-400 hover:bg-red-500/10 hover:border-red-500/60 rounded-xl text-xs font-semibold h-8"
          onClick={onClockOut}
          data-testid="button-clock-out"
        >
          <LogOut size={12} className="mr-1.5" />
          End Shift
        </Button>
      </div>
      <div className="px-6 py-3 border-b border-border/40 flex flex-wrap items-center gap-4 text-xs">
        <span className="font-semibold">Deliveries this shift</span>
        <label className="flex items-center gap-2">
          <input type="radio" name="active-delivery-mode" checked={shift.deliveryMode === "personal"} onChange={() => void onDeliveryMode("personal")} data-testid="radio-active-delivery-personal" />
          Personal · you earn 80%
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" name="active-delivery-mode" checked={shift.deliveryMode === "uber"} onChange={() => void onDeliveryMode("uber")} data-testid="radio-active-delivery-uber" />
          Uber delivers
        </label>
        {!shift.deliveryMode && <span className="text-amber-500">Choose one so customers can select delivery.</span>}
      </div>

      {/* Stats bar */}
      <div className="grid grid-cols-4 divide-x divide-border/30 border-b border-border/30">
        <div className="px-4 py-3 text-center">
          <div className="text-lg font-bold">{shiftStats.orderCount}</div>
          <div className="text-[10px] text-muted-foreground uppercase tracking-widest">Orders</div>
        </div>
        <div className="px-4 py-3 text-center">
          <div className="text-lg font-bold text-emerald-400">{fmtMoney(shiftStats.totalRevenue)}</div>
          <div className="text-[10px] text-muted-foreground uppercase tracking-widest">Revenue</div>
        </div>
        <div className="px-4 py-3 text-center">
          <div className="text-lg font-bold text-emerald-400">{fmtMoney((shift.runningCashBank ?? 0))}</div>
          <div className="text-[10px] text-muted-foreground uppercase tracking-widest flex items-center justify-center gap-0.5"><Banknote size={8} />Cash Bank</div>
        </div>
        <div className="px-4 py-3 text-center">
          <div className="text-lg font-bold">{shiftStats.byItem.reduce((s, i) => s + i.qtySold, 0)}</div>
          <div className="text-[10px] text-muted-foreground uppercase tracking-widest">Units</div>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex gap-0 border-b border-border/30">
        {[
          { key: "overview" as const, label: "Items Sold", icon: BarChart3 },
          { key: "customers" as const, label: "By Customer", icon: Users },
          { key: "inventory" as const, label: "Inventory", icon: Boxes, badge: flagCount > 0 ? flagCount : 0 },
        ].map(({ key, label, icon: Icon, badge }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold transition-all border-b-2 ${
              tab === key
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon size={11} />
            {label}
            {badge != null && badge > 0 && (
              <span className="ml-0.5 w-4 h-4 flex items-center justify-center bg-red-500/20 text-red-400 rounded-full text-[9px] font-bold">
                {badge}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="min-h-[120px]">
        {tab === "overview" && (
          shiftStats.byItem.length === 0 ? (
            <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">No items sold yet</div>
          ) : (
            <div className="divide-y divide-border/20">
              {shiftStats.byItem.map(item => (
                <div key={item.catalogItemId} className="flex justify-between items-center px-6 py-3 hover:bg-white/[0.02]">
                  <div className="text-sm font-medium">{item.name}</div>
                  <div className="flex items-center gap-4">
                    <div className="text-xs text-muted-foreground">{item.qtySold} units</div>
                    <div className="text-sm font-bold font-mono text-emerald-400">{fmtMoney(item.revenue)}</div>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {tab === "customers" && (
          shiftStats.byCustomer.length === 0 ? (
            <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">No customers served yet</div>
          ) : (
            <div className="divide-y divide-border/20">
              {shiftStats.byCustomer.map(c => (
                <div key={c.customerId} className="flex justify-between items-center px-6 py-3 hover:bg-white/[0.02]">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">{c.name}</span>
                      <span className={`px-1.5 py-0.5 rounded font-mono text-[10px] border ${c.paymentMethod === "card" ? "bg-blue-500/10 text-blue-400 border-blue-500/20" : c.paymentMethod === "comp" ? "bg-purple-500/10 text-purple-400 border-purple-500/20" : "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"}`}>
                        {c.paymentMethod ?? "cash"}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">{c.orderCount} order{c.orderCount !== 1 ? "s" : ""}</div>
                  </div>
                  <div className="text-sm font-bold font-mono">{fmtMoney(c.total)}</div>
                </div>
              ))}
            </div>
          )
        )}

        {tab === "inventory" && (
          shiftInventory.length === 0 ? (
            <div className="flex items-center justify-center py-10 text-xs text-muted-foreground">No inventory tracked</div>
          ) : (
            <div>
              <div className="grid grid-cols-[1fr_64px_64px_72px] gap-0 px-6 py-2 bg-muted/10 text-[10px] font-semibold text-muted-foreground uppercase tracking-widest border-b border-border/20">
                <span>Item</span>
                <span className="text-right">Start</span>
                <span className="text-right">Sold</span>
                <span className="text-right">Left</span>
              </div>
              {sections.map((section, si) => (
                <div key={si}>
                  {section.name && (
                    <div className="px-6 py-1.5 bg-muted/15 text-[10px] font-bold text-muted-foreground uppercase tracking-widest border-b border-border/10">
                      {section.name}
                    </div>
                  )}
                  <div className="divide-y divide-border/15">
                    {section.items.map(item => {
                      const remaining = item.quantityEnd ?? (item.quantityStart - item.quantitySold);
                      const isLow = item.unitType !== "G" && remaining <= 3 && remaining > 0;
                      const isEmpty = remaining <= 0;
                      return (
                        <div key={item.id} className={`grid grid-cols-[1fr_64px_64px_72px] gap-0 px-6 py-3 hover:bg-white/[0.02] ${item.isFlagged ? "bg-red-500/5" : ""}`}>
                          <div className="text-sm font-medium truncate pr-2 flex items-center gap-1.5">
                            {item.isFlagged && <AlertTriangle size={11} className="text-red-400 shrink-0" />}
                            {item.itemName}
                          </div>
                          <div className="text-sm font-mono text-right text-muted-foreground">{fmtQty(item.quantityStart, item.unitType)}</div>
                          <div className="text-sm font-mono text-right text-orange-400">{fmtQty(item.quantitySold, item.unitType)}</div>
                          <div className={`text-sm font-bold font-mono text-right ${
                            item.isFlagged || isEmpty ? "text-red-400"
                              : isLow ? "text-orange-400"
                              : "text-emerald-400"
                          }`}>
                            {fmtQty(remaining, item.unitType)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
      </div>
    </div>
  );
}

// ─── Fulfillment Card ─────────────────────────────────────────────────────────

const FULFILLMENT_STEPS = STAFF_FULFILLMENT_STATUSES.map(status => ({
  status,
  label: status === "in_progress" ? "Claim" : status === "ready" ? "Ready" : "Complete",
  icon: status === "in_progress" ? HandshakeIcon : status === "ready" ? DoorOpen : CheckCircle2,
  color: status === "in_progress" ? "yellow" : "emerald",
}));

function getOrderLateState(order: ExtendedOrder, nowMs = Date.now()): { label: string; stale: boolean } | null {
  if (!order.estimatedReadyAt) return null;
  const etaMs = new Date(order.estimatedReadyAt).getTime();
  if (Number.isNaN(etaMs)) return null;
  const lateMinutes = Math.floor((nowMs - etaMs) / 60_000);
  if (lateMinutes <= 0) return null;
  if (lateMinutes > 24 * 60) return { label: "Stale Order", stale: true };
  return { label: `${lateMinutes}m late`, stale: false };
}

function FulfillmentCard({ order, now, onRefresh, getToken, isAdmin }: {
  order: ExtendedOrder;
  now: number;
  onRefresh: () => void;
  getToken: () => Promise<string | null>;
  isAdmin: boolean;
}) {
  const [loading, setLoading] = useState<string | null>(null);
  const [printingReceipt, setPrintingReceipt] = useState(false);
  const [printingLabel, setPrintingLabel] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [courierState, setCourierState] = useState<string | null>(null);
  const [courierDisplay, setCourierDisplay] = useState<{ driverName?: string | null; arrivalAt?: string | null; courierStatus?: string | null; state?: string | null } | null>(null);
  const [checklist, setChecklist] = useState<Record<string, boolean>>(
    (order.handoffChecklist as Record<string, boolean> | null) ?? {}
  );
  const fulfillment = order.fulfillmentStatus as string | null;
  const safeItems = safeArray<ExtendedOrderItem>(order.items);

  useEffect(() => {
    if (order.deliveryMethod !== "uber_direct") return;
    let stopped = false;
    const refresh = async () => {
      const token = await getToken();
      const response = await fetch(`/api/orders/${order.id}/courier`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (response.ok && !stopped) {
        const body = await response.json() as { state?: string; driverName?: string | null; arrivalAt?: string | null; courierStatus?: string | null };
        setCourierState(body.state ?? null);
        setCourierDisplay(body);
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 15000);
    return () => { stopped = true; clearInterval(timer); };
  }, [getToken, order.id, order.deliveryMethod, order.updatedAt]);

  async function requestCourier() {
    setLoading("courier");
    setActionMessage(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/orders/${order.id}/courier/request`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: "{}" });
      const result = await response.json() as { error?: string; state?: string };
      if (!response.ok) throw new Error(result.error ?? result.state ?? "Courier request requires review");
      setCourierState(result.state ?? null);
      setActionMessage({ kind: "success", text: "Courier request recorded." });
      onRefresh();
    } catch (error) {
      setActionMessage({ kind: "error", text: error instanceof Error ? error.message : "Courier request failed" });
    } finally { setLoading(null); }
  }

  async function toggleChecklistItem(key: string, value: boolean) {
    const next = { ...checklist, [key]: value };
    setChecklist(next);
    try {
      const token = await getToken();
      await fetch(`/api/orders/${order.id}/delivery/handoff-checklist`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ [key]: value }),
      });
      onRefresh();
    } catch { /* non-critical */ }
  }

  async function markHandoffComplete() {
    setHandoffBusy(true);
    try {
      const token = await getToken();
      await fetch(`/api/orders/${order.id}/delivery/handoff-complete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      onRefresh();
    } catch { /* non-critical */ } finally { setHandoffBusy(false); }
  }

  async function setFulfillmentStatus(status: "in_progress" | "preparing" | "ready" | "completed") {
    if (loading !== null) return;
    setLoading(status);
    setActionMessage(null);
    try {
      const token = await getToken();
      const action = staffFulfillmentAction(order.id, status, isAdmin);
      const res = await fetch(action.endpoint, {
        method: "POST",
        headers: status === "completed"
          ? { Authorization: `Bearer ${token}` }
          : { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        ...(action.body ? { body: JSON.stringify(action.body) } : {}),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? `Request failed with HTTP ${res.status}`);
      }
      onRefresh();
      const unclaimedNow = order.assignedCsrUserId == null && order.assignedShiftId == null;
      setActionMessage({ kind: "success", text: status === "in_progress" ? (unclaimedNow ? "Order claimed." : "Order started.") : status === "ready" ? "Order ready." : "Order updated." });
    } catch (err) {
      console.error("Fulfillment action failed", err);
      setActionMessage({ kind: "error", text: err instanceof Error ? err.message : "The order could not be updated." });
    } finally { setLoading(null); }
  }

  async function setPersonalProgress(step: "depart" | "arrive") {
    if (loading !== null) return;
    setLoading(step);
    setActionMessage(null);
    try {
      const token = await getToken();
      const res = await fetch(`/api/orders/${order.id}/delivery/personal-progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ step }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Delivery progress was not saved");
      onRefresh();
      setActionMessage({ kind: "success", text: step === "depart" ? "Delivery started." : "Arrival recorded." });
    } catch (err) {
      setActionMessage({ kind: "error", text: err instanceof Error ? err.message : "Delivery progress was not saved" });
    } finally { setLoading(null); }
  }

  async function releaseToGeneralQueue() {
    setLoading("release");
    try {
      const token = await getToken();
      const response = await fetch(`/api/orders/${order.id}/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ reason: "Released from Shift/Queue management" }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "Release failed");
      onRefresh();
    } finally {
      setLoading(null);
    }
  }

  async function printReceipt() {
    setPrintingReceipt(true);
    try {
      const token = await getToken();
      await fetch(`/api/print/orders/${order.id}/receipt`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch { /* ignore fetch errors */ } finally { setPrintingReceipt(false); }
  }

  async function printLabel() {
    setPrintingLabel(true);
    try {
      const token = await getToken();
      await fetch(`/api/print/orders/${order.id}/label`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch { /* ignore fetch errors */ } finally { setPrintingLabel(false); }
  }

  const activeStep = FULFILLMENT_STEPS.findIndex(s => s.status === staffVisibleFulfillmentState(fulfillment));
  const lateState = getOrderLateState(order, now);
  const lane = csrOrderLane(order);
  const unclaimed = order.assignedCsrUserId == null && order.assignedShiftId == null;
  const deliveryKind = csrDeliveryKind(order.deliveryMethod);
  const progress = (order.handoffChecklist ?? {}) as { departed?: boolean; arrived?: boolean };
  const departed = progress.departed === true;
  const arrived = progress.arrived === true;
  const elapsedLabel = csrElapsedLabel(order.createdAt, now);
  const promisedLabel = csrPromisedLabel(order.estimatedReadyAt);
  const arrivalLabel = csrArrivalLabel(courierDisplay?.arrivalAt ?? quotedDropoffEta(order.deliveryQuote));
  const assignedLabel = order.assignedCsrName?.trim() || (order.assignedCsrUserId != null ? "Assigned CSR" : "Unassigned");
  const paymentLabel = csrPaymentLabel(order.selectedPaymentMethod ?? order.paymentMethod, order.fundingSource);
  const lateBorder = lateState ? (lateState.stale ? "border-red-400/60" : "border-amber-400/70 bg-amber-400/5") : "border-border/40";
  const received = order.createdAt ? new Date(order.createdAt) : null;
  const receivedLabel = received && !Number.isNaN(received.getTime())
    ? received.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";

  function stepAllowed(status: string) {
    if (status === "in_progress") return lane === "incoming";
    if (status === "ready") return lane === "in_process";
    if (status === "completed") return lane === "ready";
    return false;
  }

  return (
    <article className={`glass-card rounded-2xl border overflow-hidden ${lateBorder}`} data-testid={`row-queue-${order.id}`}>
      <div className="p-4 flex items-center gap-3">
        <div className="w-11 h-11 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0">
          <Link href={`/orders/${order.id}`} className="text-xs font-mono font-bold text-primary" data-testid={`link-order-${order.id}`}>#{order.id}</Link>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold truncate">{order.customerName || "Unknown"}</span>
            <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground" data-testid={`order-card-status-${order.id}`}>{csrStatusLabel(order)}</span>
            <span className={`text-[10px] font-semibold uppercase tracking-wide rounded-full border px-2 py-0.5 ${csrFulfillmentKind(order.deliveryMethod) === "Delivery" ? "border-primary/30 bg-primary/10 text-primary" : "border-border/50"}`} data-testid={`order-card-fulfillment-${order.id}`}>{csrFulfillmentKind(order.deliveryMethod)}</span>
            <span className="text-[10px] font-semibold" data-testid={`order-card-payment-${order.id}`}>{paymentLabel}</span>
            <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${order.paymentStatus === "paid" ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/20" : "bg-yellow-500/15 text-yellow-400 border-yellow-500/20"}`}>
              {order.paymentStatus === "paid" ? "PAID" : order.paymentStatus?.toUpperCase()}
            </span>
            {order.paymentMethod && (
              <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${order.paymentMethod.includes("paypal_card") ? "bg-blue-500/15 text-blue-400 border-blue-500/20" : order.paymentMethod.includes("customer_credit") ? "bg-purple-500/15 text-purple-400 border-purple-500/20" : "bg-green-500/15 text-green-400 border-green-500/20"}`}>
                {order.paymentMethod.toUpperCase()}
              </span>
            )}
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border border-border/50">
              {order.assignedCsrUserId ? `Claimed by agent ${order.assignedCsrUserId}` : "Unassigned · General Queue"}
            </span>
            {fulfillment && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border border-primary/20 bg-primary/10 text-primary capitalize">
                {fulfillment.replace(/_/g, " ")}
              </span>
            )}
            {lateState && (
              <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${lateState.stale ? "bg-red-500/15 text-red-300 border-red-500/30" : "bg-amber-500/15 text-amber-300 border-amber-500/30"}`}>
                {lateState.label}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground mt-0.5">
            <span className="flex items-center gap-1">
              <Clock size={10} />
              Received {receivedLabel}
            </span>
            {elapsedLabel && <span data-testid={`order-card-elapsed-${order.id}`}>{elapsedLabel}</span>}
            <span data-testid={`order-card-csr-${order.id}`}>CSR: {assignedLabel}</span>
            {promisedLabel && <span data-testid={`order-card-promised-${order.id}`}>{promisedLabel}</span>}
            <span>{safeItems.length} item{safeItems.length !== 1 ? "s" : ""}</span>
            <span className="font-mono font-bold text-foreground" data-testid={`order-card-total-${order.id}`}>
              ${order.total?.toLocaleString(undefined, { minimumFractionDigits: 2 })}
            </span>
            {order.deliveryMethod && order.deliveryMethod !== "pickup" && (
              <span className="flex items-center gap-1 text-primary">
                <Truck size={10} />
                {order.deliveryMethod === "uber_direct" ? "Uber Courier" : "Delivery"}
              </span>
            )}
          </div>
        </div>
        <button onClick={() => setExpanded(e => !e)} className="text-muted-foreground hover:text-foreground p-1">
          <ChevronRight size={16} className={`transition-transform ${expanded ? "rotate-90" : ""}`} />
        </button>
      </div>

      {expanded && (
        <div className="border-t border-border/30 bg-muted/10 px-4 py-3 space-y-2">
          {order.deliveryMethod && order.deliveryMethod !== "pickup" && (
            <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-xs space-y-2" data-testid={`delivery-info-${order.id}`}>
              <div className="flex items-center gap-2 text-[10px] font-semibold text-primary uppercase tracking-widest">
                <Truck size={12} /> Delivery
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <div className="text-muted-foreground">Method</div>
                  <div className="font-mono font-semibold">{order.deliveryMethod === "uber_direct" ? "Uber Courier" : "Manual delivery"}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Fee</div>
                  <div className="font-mono font-semibold">{order.deliveryFee != null ? `$${order.deliveryFee.toFixed(2)}` : "—"}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">ETA</div>
                  <div className="font-mono font-semibold">
                    {formatCourierEta(order.deliveryQuote?.dropoffEta) ?? (order.deliveryQuote?.duration ? `${order.deliveryQuote.duration} min` : "—")}
                  </div>
                </div>
              </div>
              {order.shippingAddress && (
                <div className="pt-2 border-t border-primary/10 text-muted-foreground">
                  {order.shippingAddress}
                </div>
              )}
              {order.trackingUrl && (
                <div className="pt-2 border-t border-primary/10 space-y-2">
                  <div className="flex items-center gap-1.5">
                    <AlertTriangle size={10} className="text-amber-400 shrink-0" />
                    <span className="text-[10px] font-bold text-amber-400 uppercase tracking-widest">Customer Tracking Link Received</span>
                  </div>
                  <a
                    href={order.trackingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
                    data-testid={`btn-open-tracking-${order.id}`}
                  >
                    <ExternalLink size={12} /> Open Uber Tracking
                  </a>
                  <div className="space-y-1 pt-1">
                    {([
                      { key: "driverMatched", label: "Driver name matched" },
                      { key: "vehicleMatched", label: "Vehicle matched" },
                      { key: "plateMatched", label: "License plate matched" },
                      { key: "sealedDiscreet", label: "Package sealed / discreet" },
                      { key: "handedToCourier", label: "Package handed to courier" },
                    ] as { key: string; label: string }[]).map(({ key, label }) => (
                      <label key={key} className="flex items-center gap-2 cursor-pointer text-xs select-none">
                        <input
                          type="checkbox"
                          checked={!!checklist[key]}
                          onChange={e => void toggleChecklistItem(key, e.target.checked)}
                          className="rounded accent-primary"
                          data-testid={`checklist-${key}-${order.id}`}
                        />
                        <span className={checklist[key] ? "line-through text-muted-foreground/60" : ""}>{label}</span>
                      </label>
                    ))}
                  </div>
                  {order.handoffCompletedAt ? (
                    <div className="flex items-center gap-1.5 text-xs text-emerald-400">
                      <CheckCircle2 size={12} />
                      Handed off {new Date(order.handoffCompletedAt as string).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      className="w-full h-7 text-xs rounded-xl bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/30"
                      disabled={handoffBusy}
                      onClick={() => void markHandoffComplete()}
                      data-testid={`btn-handoff-complete-${order.id}`}
                    >
                      <CheckCircle2 size={11} className="mr-1.5" />
                      {handoffBusy ? "Marking..." : "Mark Handoff Complete"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-2">Line Items</div>
          {safeItems.map((item, i) => (
            <div key={i} className="flex items-start gap-3 text-xs py-2 border-b border-border/20 last:border-0">
              <div className="flex-1">
                <div className="font-semibold">{csrItemName(item)}</div>
                {item.luciferCruzName && item.luciferCruzName !== item.catalogItemName && (
                  <div className="text-muted-foreground text-[11px] mt-0.5">LC: {item.luciferCruzName}</div>
                )}
                {item.receiptName && (
                  <div className="text-muted-foreground/60 text-[10px]">Receipt: {item.receiptName}</div>
                )}
                {item.specialComponents && item.specialComponents.length > 0 && (
                  <div className="text-muted-foreground text-[11px] mt-0.5">
                    Includes {item.specialComponents.map(component => `${component.quantity} ${component.name}`).join(", ")}
                  </div>
                )}
                {item.inventoryDeductions && item.inventoryDeductions.length > 0 && (
                  <div className="text-muted-foreground/70 text-[10px] mt-0.5">
                    Pulled from {item.inventoryDeductions.map(d => `${d.locationName ?? `location #${d.locationId}`} (${d.quantity})`).join(", ")}
                  </div>
                )}
              </div>
              <div className="text-right shrink-0">
                <div className="font-mono">×{item.quantity}</div>
                <div className="text-muted-foreground font-mono">${item.unitPrice?.toFixed(2)}</div>
              </div>
            </div>
          ))}
        </div>
      )}
      <ul className="px-4 pb-1 space-y-1 text-sm">
        {safeItems.filter(item => (item.quantity ?? 0) > 0).map((item, index) => (
          <li key={item.id ?? index} className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span>{csrItemName(item)}</span>
              {item.specialComponents && item.specialComponents.length > 0 && (
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {item.specialComponents.map(component => `${component.quantity ? `${component.quantity} ` : ""}${component.name}`).join(", ")}
                </span>
              )}
            </span>
            <span className="font-mono text-xs text-muted-foreground shrink-0">×{item.quantity}</span>
          </li>
        ))}
      </ul>
      {deliveryKind === "uber" && (
        <div className="mx-4 rounded-xl border border-border/40 p-3 text-xs space-y-1" data-testid={`order-card-uber-${order.id}`}>
          <div className="font-semibold">Uber delivery</div>
          <div>Driver: {courierDisplay?.driverName?.trim() || "Waiting for Uber to assign a driver"}</div>
          <div>Arrival: {arrivalLabel ?? "Waiting for an arrival time"}</div>
          {(courierDisplay?.courierStatus || courierDisplay?.state || courierState) && <div>Status: {courierDisplay?.courierStatus || courierDisplay?.state || courierState}</div>}
          {order.trackingUrl && (
            <a href={order.trackingUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline">
              Uber tracking <ExternalLink size={11} />
            </a>
          )}
        </div>
      )}
      {deliveryKind === "personal" && (
        <div className="mx-4 rounded-xl border border-border/40 p-3 text-xs space-y-2" data-testid={`order-card-personal-${order.id}`}>
          <div className="font-semibold">Personal delivery</div>
          <p className="whitespace-pre-wrap" data-testid={`order-card-address-${order.id}`}>{order.shippingAddress?.trim() || "No delivery address on this order."}</p>
          {lane === "ready" && (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button type="button" size="sm" className="rounded-xl" disabled={loading !== null || departed} onClick={() => void setPersonalProgress("depart")} data-testid={`button-begin-delivery-${order.id}`}>
                {loading === "depart" ? "Starting…" : departed ? "Delivery started" : "Begin delivery"}
              </Button>
              <Button type="button" size="sm" variant="outline" className="rounded-xl" disabled={loading !== null || !departed || arrived} onClick={() => void setPersonalProgress("arrive")} data-testid={`button-arrived-${order.id}`}>
                {loading === "arrive" ? "Saving…" : arrived ? "Arrived" : "I have arrived"}
              </Button>
            </div>
          )}
        </div>
      )}
      {actionMessage && (
        <div
          role={actionMessage.kind === "error" ? "alert" : "status"}
          className={`mx-4 mb-3 rounded-lg border px-3 py-2 text-xs ${actionMessage.kind === "error" ? "border-red-500/30 bg-red-500/10 text-red-300" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"}`}
          data-testid={`claim-message-${order.id}`}
        >
          {actionMessage.text}
        </div>
      )}

      <div className="border-t border-border/30 px-4 py-2.5 flex items-center gap-2">
        <Button size="sm" variant="outline" className="gap-1.5 text-xs h-7 rounded-lg border-border/50" onClick={printReceipt} disabled={printingReceipt}>
          {printingReceipt ? <RefreshCw size={11} className="animate-spin" /> : <Printer size={11} />}
          Receipt
        </Button>
        <Button size="sm" variant="outline" className="gap-1.5 text-xs h-7 rounded-lg border-border/50" onClick={printLabel} disabled={printingLabel}>
          {printingLabel ? <RefreshCw size={11} className="animate-spin" /> : <Printer size={11} />}
          Label
        </Button>
        <Link href={`/orders/${order.id}`} className="ml-auto text-[11px] text-muted-foreground hover:text-foreground transition-colors">
          View Detail →
        </Link>
      </div>

      <div className="border-t border-border/30 px-4 py-3">
        <div className="flex flex-wrap gap-2 mb-3">
          <Link href={`/orders/${order.id}`} className="inline-flex items-center rounded-lg border px-3 py-1.5 text-xs font-semibold">Open order</Link>
          {order.assignedCsrUserId && order.paymentStatus !== "paid" && (
            <Button size="sm" variant="outline" onClick={() => void releaseToGeneralQueue()} disabled={loading !== null} data-testid={`button-release-${order.id}`}>Release to General Queue</Button>
          )}
        </div>
        <div className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-2">Fulfillment</div>
        <div className="flex flex-wrap gap-2">
          {FULFILLMENT_STEPS.map((step, idx) => {
            const isDone = activeStep >= idx;
            const isActive = fulfillment === step.status;
            const Icon = step.icon;
            const isLast = idx === FULFILLMENT_STEPS.length - 1;
            return (
              <button
                key={step.status}
                type="button"
                disabled={loading !== null || !stepAllowed(step.status)}
                onClick={() => setFulfillmentStatus(step.status)}
                data-testid={`button-fulfillment-${step.status}-${order.id}`}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xl border transition-all ${
                  isActive
                    ? isLast
                      ? "bg-red-500/20 border-red-500/40 text-red-400"
                      : "bg-primary/15 border-primary/40 text-primary"
                    : isDone && !isLast
                    ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-400"
                    : "bg-muted/20 border-border/40 text-muted-foreground hover:border-border"
                }`}
              >
                {loading === step.status
                  ? <RefreshCw size={11} className="animate-spin" />
                  : isDone && !isActive && !isLast
                  ? <CheckCircle2 size={11} />
                  : <Icon size={11} />}
                {step.status === "in_progress" ? (unclaimed ? "Claim" : "Start order") : step.status === "ready" ? "Order ready" : step.label}
              </button>
            );
          })}
          {order.deliveryMethod === "uber_direct" && fulfillment === "ready" && (
            <Button size="sm" onClick={() => void requestCourier()} disabled={loading !== null || order.paymentStatus !== "paid" || ![null, "payment_pending", "awaiting_staff_request"].includes(courierState)} data-testid={`button-request-delivery-${order.id}`}>
              Request Delivery
            </Button>
          )}
        </div>
        {order.deliveryMethod === "uber_direct" && courierState && <p className="mt-2 text-xs text-muted-foreground" role="status">Courier: {({ awaiting_staff_request: "Awaiting staff request", delivery_create_pending: "Request pending", delivery_created: "Courier requested", reconciliation_required: "Status under review", manual_reconciliation_required: "Operator review required", delivered: "Delivered", canceled: "Canceled" } as Record<string, string>)[courierState] ?? "Status pending"}</p>}
      </div>
    </article>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

function CustomerServiceRepQueueContent() {
  const [location, navigate] = useLocation();
  const staffView = staffQueueView(location);
  const [summaryData, setSummaryData] = useState<SummaryData | null>(null);
  const [queueData, setQueueData] = useState<{ orders: ExtendedOrder[]; total: number }>({ orders: [], total: 0 });
  const [isLoadingQueue, setIsLoadingQueue] = useState(false);
  const [queueLoadError, setQueueLoadError] = useState<string | null>(null);
  const [completedOrders, setCompletedOrders] = useState<ExtendedOrder[]>([]);
  const [completedLoadError, setCompletedLoadError] = useState<string | null>(null);
  const [isLoadingCompleted, setIsLoadingCompleted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [showClockOutModal, setShowClockOutModal] = useState(false);
  const queryClient = useQueryClient();
  const { getToken } = useAuth();
  const { data: user } = useGetCurrentUser({ query: { queryKey: ["getCurrentUser"] } });

  const { shift, setShift, loading: shiftLoading, refetch: refetchShift } = useShift(getToken);

  const userRole = normalizeUiRole(user?.role);
  const isAdmin = userRole === "admin" || userRole === "global_admin";
  const canManageGeneralSession = userRole === "supervisor" || userRole === "admin" || userRole === "global_admin";
  const [debugEntries, setDebugEntries] = useState<DebugEntry[]>([]);
  const [generalSession, setGeneralSession] = useState<GeneralQueueSessionState>({ session: null, participants: [] });
  const [sessionOptions, setSessionOptions] = useState<GeneralSessionOptions>({ locations: [], boxes: [], eligibleCsrs: [] });
  const [selectedLocationId, setSelectedLocationId] = useState("");
  const [selectedRegisterBoxId, setSelectedRegisterBoxId] = useState("");
  const [selectedParticipantId, setSelectedParticipantId] = useState("");
  const [openingBalance, setOpeningBalance] = useState("0.00");
  const [closingBalance, setClosingBalance] = useState("");
  const [discrepancyReason, setDiscrepancyReason] = useState("");
  const [openIdempotencyKey, setOpenIdempotencyKey] = useState(() => crypto.randomUUID());
  const [closeIdempotencyKey, setCloseIdempotencyKey] = useState(() => crypto.randomUUID());
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);
  const [generalSessionLoadError, setGeneralSessionLoadError] = useState<string | null>(null);

  const fetchQueue = useCallback(async () => {
    setIsLoadingQueue(true);
    try {
      const token = await getToken();
      const res = await fetch("/api/shift-queue/orders", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error(res.status === 429 ? "Order list is temporarily rate-limited. Try again shortly." : "Could not load the order list.");
      const json = await res.json() as { orders?: ExtendedOrder[]; total?: number };
      const safeOrders = safeArray<ExtendedOrder>(json.orders);
      setQueueData({ orders: safeOrders, total: json.total ?? 0 });
      setQueueLoadError(null);
    } catch (error) {
      setQueueLoadError(error instanceof Error ? error.message : "Could not load the order list.");
    } finally {
      setIsLoadingQueue(false);
    }
  }, [getToken]);

  const fetchGeneralSession = useCallback(async () => {
    try {
      const token = await getToken();
      const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
      const [sessionResponse, optionsResponse] = await Promise.all([
        fetch("/api/shift-queue/general/session", { headers }),
        canManageGeneralSession ? fetch("/api/shift-queue/general/session/options", { headers }) : Promise.resolve(null),
      ]);
      if (!sessionResponse.ok || (optionsResponse != null && !optionsResponse.ok)) {
        const rateLimited = sessionResponse.status === 429 || optionsResponse?.status === 429;
        throw new Error(rateLimited ? "General Queue is temporarily rate-limited. Try again shortly." : "Could not refresh General Queue settings.");
      }
      const sessionState = await sessionResponse.json() as GeneralQueueSessionState;
      setGeneralSession(sessionState);
      const expectedClose = sessionState.session?.expectedClosingCash ?? sessionState.session?.openingBalance;
      if (expectedClose != null) {
        setClosingBalance(current => current === "" ? Number(expectedClose).toFixed(2) : current);
      }
      if (optionsResponse) {
        const data = await optionsResponse.json() as Partial<GeneralSessionOptions>;
        const options = { locations: safeArray(data.locations), boxes: safeArray(data.boxes), eligibleCsrs: safeArray(data.eligibleCsrs) };
        setSessionOptions(options);
        setSelectedLocationId(current => current || String(options.locations[0]?.locationId ?? ""));
        setSelectedParticipantId(current => current || String(options.eligibleCsrs[0]?.id ?? ""));
      }
      setGeneralSessionLoadError(null);
    } catch (error) {
      setGeneralSessionLoadError(error instanceof Error ? error.message : "Could not refresh General Queue settings.");
    }
  }, [canManageGeneralSession, getToken]);

  const fetchCompleted = useCallback(async () => {
    if (staffView !== "completed") return;
    setIsLoadingCompleted(true);
    try {
      const token = await getToken();
      const res = await fetch("/api/shift-queue/completed", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error(res.status === 429 ? "Completed orders are temporarily rate-limited. Try again shortly." : "Could not load completed orders.");
      const json = await res.json() as { orders?: ExtendedOrder[] };
      setCompletedOrders(safeArray<ExtendedOrder>(json.orders));
      setCompletedLoadError(null);
    } catch (error) {
      setCompletedLoadError(error instanceof Error ? error.message : "Could not load completed orders.");
    } finally {
      setIsLoadingCompleted(false);
    }
  }, [getToken, staffView]);

  const safeOrders = safeArray<ExtendedOrder>(queueData.orders);
  const ordersBySection: Record<CsrBoardSection, ExtendedOrder[]> = {
    general: sortOrdersOldestFirst(safeOrders.filter(order => csrOrderSection(order) === "general")),
    in_progress: sortOrdersOldestFirst(safeOrders.filter(order => csrOrderSection(order) === "in_progress")),
    ready: sortOrdersOldestFirst(safeOrders.filter(order => csrOrderSection(order) === "ready")),
  };
  const openOrderCount = ordersBySection.general.length + ordersBySection.in_progress.length + ordersBySection.ready.length;
  const search = location.includes("?") ? location.slice(location.indexOf("?") + 1) : "";
  const panels = visibleStaffPanels(staffView, Boolean(shift), new URLSearchParams(search).has("openGeneralQueue"));
  const pageTitle = staffView === "orders" ? "Orders" : staffView === "completed" ? "Completed Orders" : "Shift info";
  const pageSubtitle = staffView === "orders"
    ? "Pickup and delivery orders. Claim, prepare, and close each card."
    : staffView === "completed"
      ? "Orders closed during this shift."
      : "Start shift, manage inventory, and track the cash bank.";

  const refresh = useCallback(() => {
    for (const queryKey of [
      ["shiftQueueOrders"],
      ["generalQueueOrders"],
      ["csrAssignedOrders"],
      ["queueCounts"],
      ["activeAssignment"],
      ["getCurrentShift"],
      ["getOrders"],
      ["getOrder"],
    ]) {
      queryClient.invalidateQueries({ queryKey });
    }
    void fetchQueue();
    void fetchCompleted();
    refetchShift();
    void fetchGeneralSession();
  }, [fetchCompleted, fetchGeneralSession, fetchQueue, queryClient, refetchShift]);

  useOrderEvents(() => {
    refresh();
  }, Boolean(shift) || staffView === "orders");

  useEffect(() => {
    void fetchQueue();
    void fetchGeneralSession();
    void fetchCompleted();
  }, [fetchCompleted, fetchGeneralSession, fetchQueue, shift]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!shift && staffView !== "orders" && staffView !== "completed") return;
    const timer = setInterval(() => {
      refetchShift();
      void fetchQueue();
      void fetchCompleted();
    }, 30_000);
    return () => clearInterval(timer);
  }, [shift, staffView, refetchShift, fetchQueue, fetchCompleted]);

  const handleClockIn = async (snapshot: InventorySnapshot[], cashBankStart: number, setup: ShiftSetup) => {
    const token = await getToken();
    const method = "POST";
    const endpoint = "/api/shifts/clock-in";
    const res = await fetch(endpoint, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        inventorySnapshot: snapshot,
        cashBankStart,
        boxAssignmentId: setup.boxAssignmentId,
        setup: {
          shiftLocationId: setup.shiftLocationId,
          deliveryOptionId: setup.deliveryOptionId,
          wifiReady: setup.wifiReady,
          printerReady: setup.printerReady,
          locationReady: setup.locationReady,
          csrDeliveryOptIn: setup.deliveryMode === "personal",
          deliveryMode: setup.deliveryMode,
          wifiSsid: setup.wifiSsid ?? "",
          pickupNote: setup.pickupNote ?? "",
          inventoryConfirmed: setup.inventoryConfirmed === true,
          startingInventoryConfirmed: setup.inventoryConfirmed === true,
        },
      }),
    });
    const contentType = res.headers.get("content-type") ?? "";
    const responseData = contentType.includes("application/json") ? (await res.json() as Record<string, unknown>) : null;
    if (isAdmin && !res.ok) {
      setDebugEntries(prev => [{
        label: "Clock-in (failed)",
        method,
        endpoint,
        status: res.status,
        response: responseData,
        timestamp: new Date().toLocaleTimeString(),
      }, ...prev]);
    }
    if (!res.ok) {
      if (res.status === 403) {
        throw new Error("Access denied — ask an admin to confirm this account is active and has a CSR alias such as Customer Service Rep/CSR/QSR.");
      }
      const msg = responseData
        ? ((responseData as { error?: string }).error ?? "Clock-in failed")
        : `Clock-in failed (${res.status})`;
      throw new Error(msg);
    }

    // POST /api/shifts/clock-in is intentionally idempotent. If the CSR is
    // already active, the server returns 200 with { alreadyClockedIn: true,
    // shift }. Treat that as a usable POS state instead of surfacing the raw
    // JSON/debug response as an error.
    if (responseData?.shift) {
      setShift(normalizeActiveShift(responseData.shift as RawShift));
    }
    await refetchShift();
  };

  const handleClockOutConfirm = async (data: {
    endingInventory: { shiftInventoryItemId: number; quantityEndActual: number }[];
    cashBankEnd: number;
  }) => {
    const token = await getToken();
    const res = await fetch("/api/shifts/clock-out", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    });
    if (res.ok) {
      const resData = await res.json();
      setShift(null);
      setShowClockOutModal(false);
      setSummaryData(normalizeSummaryData(resData.summary));
    }
  };

  // All roles that can clock in — must match SHIFT_OPERATOR_ROLES in shifts.ts
  const isStaff = userRole === "csr" || userRole === "admin" || userRole === "global_admin";
  // Spec: CSR alert banner + Accept controls are CSR-only. Supervisors/admins
  // get the supervisor surfaces (delayed list, reassign panel) instead.
  const isCsrOnly = userRole === "csr";
  async function openGeneralQueueSession() {
    const locationId = Number(selectedLocationId);
    const registerBoxId = selectedRegisterBoxId ? Number(selectedRegisterBoxId) : null;
    setSessionMessage(null);
    const token = await getToken();
    const response = await fetch("/api/shift-queue/general/session/open", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ registerBoxId, locationId, openingBalance: Number(openingBalance), idempotencyKey: openIdempotencyKey }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { setSessionMessage(data.error ?? "Could not open General Queue cash session"); return; }
    setSessionMessage("General Queue cash session opened.");
    setOpenIdempotencyKey(crypto.randomUUID());
    await fetchGeneralSession();
    const returnOrder = new URLSearchParams(window.location.search).get("returnOrder");
    if (returnOrder && /^\d+$/.test(returnOrder)) navigate(`/orders/${returnOrder}?cashCloseout=1`);
  }

  async function manageParticipant(method: "POST" | "DELETE", participantId: number) {
    if (!generalSession.session) return;
    const token = await getToken();
    const endpoint = method === "POST" ? `/api/shift-queue/general/session/${generalSession.session.id}/participants` : `/api/shift-queue/general/session/${generalSession.session.id}/participants/${participantId}`;
    const response = await fetch(endpoint, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(method === "POST" ? { "Content-Type": "application/json" } : {}) }, ...(method === "POST" ? { body: JSON.stringify({ userId: participantId }) } : {}) });
    const data = await response.json().catch(() => ({}));
    setSessionMessage(response.ok ? (method === "POST" ? "Participant added." : "Participant removed.") : data.error ?? "Could not update participant");
    if (response.ok) await fetchGeneralSession();
  }

  async function joinGeneralQueueSession() {
    if (!generalSession.session) return;
    const token = await getToken();
    const response = await fetch(`/api/shift-queue/general/session/${generalSession.session.id}/join`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const data = await response.json().catch(() => ({}));
    setSessionMessage(response.ok ? "Joined General Queue cash session." : data.error ?? "Could not join session");
    if (response.ok) await fetchGeneralSession();
  }

  async function closeGeneralQueueSession() {
    if (!generalSession.session) return;
    const token = await getToken();
    const response = await fetch(`/api/shift-queue/general/session/${generalSession.session.id}/close`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ closingBalance: Number(closingBalance), idempotencyKey: closeIdempotencyKey, ...(discrepancyReason.trim() ? { discrepancyReason: discrepancyReason.trim() } : {}) }),
    });
    const data = await response.json().catch(() => ({}));
    setSessionMessage(response.ok ? "General Queue cash session closed and reconciled." : data.error ?? "Could not close session");
    if (response.ok) { setCloseIdempotencyKey(crypto.randomUUID()); await fetchGeneralSession(); }
  }

  return (
    <div className={`space-y-6 mx-auto ${staffView === "orders" ? "max-w-7xl" : "max-w-4xl"}`}>
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight" data-testid="text-title">
            {pageTitle}
          </h1>
          <p className="text-sm text-muted-foreground mt-1" data-testid="text-subtitle">
            {pageSubtitle}
          </p>
        </div>
        <Button variant="ghost" size="icon" className="h-9 w-9 rounded-xl" onClick={refresh} title="Refresh">
          <RefreshCw size={16} />
        </Button>
      </div>

      {/* Task #12: realtime CSR alert banner — CSR roles only */}
      {isCsrOnly && user?.id != null && (
        <CsrAlertBanner currentUserId={user.id} onAccepted={refresh} />
      )}

      {staffView === "info" && <section className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-4" data-testid="general-queue-management">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">View General Queue</h2>
            <p className="text-xs text-muted-foreground mt-1">
              Cash session: <span className={generalSession.session ? "text-emerald-400 font-semibold" : "text-amber-400 font-semibold"}>{generalSession.session ? "Open" : "No open cash session"}</span>
            </p>
          </div>
          {generalSession.session && isCsrOnly && !generalSession.participants.some(participant => participant.id === user?.id) && <Button size="sm" onClick={() => void joinGeneralQueueSession()} data-testid="button-join-general-session">Join Cash Session</Button>}
        </div>
        {generalSession.session ? (
          <div className="space-y-3">
            <div className="grid gap-1 text-xs sm:grid-cols-2">
              <div>Location: {generalSession.session.locationName ?? `Location ${generalSession.session.locationId}`}</div>
              <div>Register: {generalSession.session.registerLabel ?? "No register selected"}</div>
              <div>Opened by: {`${generalSession.session.opener?.firstName ?? ""} ${generalSession.session.opener?.lastName ?? ""}`.trim() || generalSession.session.opener?.email || "Authorized manager"}</div>
              <div>Opened: {new Date(generalSession.session.openedAt).toLocaleString()}</div>
              <div>Opening amount: ${Number(generalSession.session.openingBalance).toFixed(2)}</div>
              <div>Accountable cash: ${Number(generalSession.session.accountableCash ?? 0).toFixed(2)}</div>
              <div>Expected closing cash: ${Number(generalSession.session.expectedClosingCash ?? generalSession.session.openingBalance).toFixed(2)}</div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-widest text-muted-foreground mb-1">Participating agents</div>
              <div className="flex flex-wrap gap-2">
                {generalSession.participants.map(participant => <span key={participant.id} className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs">{`${participant.firstName ?? ""} ${participant.lastName ?? ""}`.trim() || participant.email || `Agent ${participant.id}`}{canManageGeneralSession && <button type="button" aria-label="Remove participant" onClick={() => void manageParticipant("DELETE", participant.id)}>×</button>}</span>)}
              </div>
            </div>
            {canManageGeneralSession && (
              <div className="space-y-2 max-w-xl">
                <div className="flex gap-2">
                  <select className="h-10 flex-1 rounded-md border bg-background px-3 text-sm" value={selectedParticipantId} onChange={event => setSelectedParticipantId(event.target.value)} aria-label="Eligible CSR">
                    {sessionOptions.eligibleCsrs.filter(csr => !generalSession.participants.some(participant => participant.id === csr.id)).map(csr => <option key={csr.id} value={csr.id}>{`${csr.firstName ?? ""} ${csr.lastName ?? ""}`.trim() || csr.email || `CSR ${csr.id}`}</option>)}
                  </select>
                  <Button variant="outline" onClick={() => void manageParticipant("POST", Number(selectedParticipantId))} disabled={!selectedParticipantId}>Add Participant</Button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Input inputMode="decimal" placeholder="Counted cash" value={closingBalance} onChange={event => setClosingBalance(event.target.value)} />
                  <Input placeholder="Discrepancy reason (required above threshold)" value={discrepancyReason} onChange={event => setDiscrepancyReason(event.target.value)} />
                </div>
                <Button variant="outline" onClick={() => void closeGeneralQueueSession()} disabled={!closingBalance} data-testid="button-close-general-session">Reconcile &amp; Close</Button>
              </div>
            )}
          </div>
        ) : canManageGeneralSession ? (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_140px_auto]">
            <select className="h-10 rounded-md border bg-background px-3 text-sm" value={selectedLocationId} onChange={event => { setSelectedLocationId(event.target.value); setSelectedRegisterBoxId(""); }} data-testid="select-general-session-location">
              <option value="">Select location</option>
              {sessionOptions.locations.map(option => <option key={option.locationId} value={option.locationId}>{option.locationName}</option>)}
            </select>
            <select className="h-10 rounded-md border bg-background px-3 text-sm" value={selectedRegisterBoxId} onChange={event => setSelectedRegisterBoxId(event.target.value)} data-testid="select-general-session-register">
              <option value="">No register (optional)</option>
              {sessionOptions.boxes.filter(box => box.locationIds.includes(Number(selectedLocationId))).map(box => <option key={box.registerBoxId} value={box.registerBoxId}>{box.registerLabel}</option>)}
            </select>
            <Input inputMode="decimal" value={openingBalance} onChange={event => setOpeningBalance(event.target.value)} aria-label="Opening balance" />
            <Button onClick={() => void openGeneralQueueSession()} disabled={!selectedLocationId || !/^\d+(\.\d{1,2})?$/.test(openingBalance)} data-testid="button-open-general-session">Open Cash Session</Button>
          </div>
        ) : (
          <p className="text-xs text-amber-300">A supervisor or manager must open a General Queue cash session before cash can be accepted.</p>
        )}
        {sessionMessage && <p className="text-xs text-muted-foreground">{sessionMessage}</p>}
        {generalSessionLoadError && <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs"><span>{generalSessionLoadError}</span><Button size="sm" variant="outline" onClick={() => void fetchGeneralSession()}>Retry</Button></div>}
      </section>}

      {/* Shift panel stays on Shift info. Orders is the card board. */}
      {staffView === "info" && isStaff && (
        shiftLoading ? (
          <div className="h-24 animate-pulse bg-muted/20 rounded-2xl" />
        ) : shift ? (
          <ActiveShiftPanel shift={shift} onClockOut={() => setShowClockOutModal(true)} onDeliveryMode={async (mode) => {
            const token = await getToken();
            const res = await fetch("/api/shifts/active-delivery-mode", {
              method: "POST",
              headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
              body: JSON.stringify({ deliveryMode: mode }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error((data as { error?: string }).error ?? "Could not save the delivery style");
            if ((data as { shift?: RawShift }).shift) setShift(normalizeActiveShift((data as { shift: RawShift }).shift));
            await refetchShift();
          }} />
        ) : (
          <ClockInPanel onClockIn={handleClockIn} getToken={getToken} />
        )
      )}

      {/* Admin debug panel — clock-in/out calls */}
      {staffView === "info" && isAdmin && debugEntries.length > 0 && (
        <DebugPanel entries={debugEntries} onClear={() => setDebugEntries([])} />
      )}

      {panels.orderCards && (
        <div className="space-y-6">
          {queueLoadError && <div role="alert" data-testid="queue-load-error" className="flex items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm"><span>{queueLoadError}</span><Button size="sm" variant="outline" onClick={() => void fetchQueue()}>Retry</Button></div>}
          {isLoadingQueue && safeOrders.length === 0 ? (
            <div className="space-y-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-24 animate-pulse bg-muted/20 rounded-2xl" />
              ))}
            </div>
          ) : openOrderCount === 0 && !queueLoadError ? (
            <div className="glass-card rounded-2xl flex flex-col items-center justify-center py-20 text-center">
              <div className="w-14 h-14 rounded-2xl bg-muted/20 flex items-center justify-center mb-4">
                <Package size={24} className="text-muted-foreground" />
              </div>
              <h3 className="font-semibold text-sm mb-1">Queue is clear</h3>
              <p className="text-xs text-muted-foreground">No open pickup or delivery orders.</p>
            </div>
          ) : (
            ORDER_SECTIONS.map((section) => {
              const rows = ordersBySection[section.id];
              if (rows.length === 0) return null;
              return (
                <section key={section.id} className="space-y-3" data-testid={`orders-section-${section.id}`}>
                  <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{section.title}</h2>
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 items-start" data-testid="orders-card-grid">
                    {rows.map((order) => (
                      <FulfillmentCard
                        key={order.id}
                        order={order}
                        now={now}
                        onRefresh={refresh}
                        getToken={getToken}
                        isAdmin={isAdmin}
                      />
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>
      )}

      {panels.completedOrders && (
        <div className="space-y-3">
          {completedLoadError && <div role="alert" data-testid="completed-load-error" className="flex items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm"><span>{completedLoadError}</span><Button size="sm" variant="outline" onClick={() => void fetchCompleted()}>Retry</Button></div>}
          {isLoadingCompleted && completedOrders.length === 0 ? (
            <div className="space-y-3">
              {[1, 2].map((i) => (
                <div key={i} className="h-16 animate-pulse bg-muted/20 rounded-2xl" />
              ))}
            </div>
          ) : completedOrders.length === 0 ? (
            <div className="glass-card rounded-2xl py-16 text-center" data-testid="completed-orders-empty">
              <h3 className="font-semibold text-sm mb-1">No completed orders in this shift.</h3>
              {!shift && <p className="text-xs text-muted-foreground">Clock in on Shift info to see orders closed during your shift.</p>}
            </div>
          ) : (
            completedOrders.map((order) => (
              <Link key={order.id} href={`/orders/${order.id}`} className="glass-card rounded-2xl border border-border/40 p-4 flex items-center justify-between gap-3" data-testid={`link-completed-order-${order.id}`}>
                <span className="font-mono text-sm font-bold text-primary">#{order.id}</span>
                <span className="flex-1 truncate text-sm">{order.customerName || "Unknown"}</span>
                <span className="text-xs uppercase text-muted-foreground">{order.fulfillmentStatus ?? order.status}</span>
                <span className="font-mono text-sm">${order.total?.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
              </Link>
            ))
          )}
        </div>
      )}

      {/* Clock-out modal — collects ending inventory + cash */}
      {showClockOutModal && shift && (
        <ClockOutModal
          shift={shift}
          onConfirm={handleClockOutConfirm}
          onCancel={() => setShowClockOutModal(false)}
        />
      )}

      {/* End-of-shift summary modal */}
      {summaryData && (
        <ShiftSummaryModal summary={summaryData} onClose={() => setSummaryData(null)} />
      )}
    </div>
  );
}


export default function CustomerServiceRepQueue() {
  return (
    <StaffErrorBoundary>
      <CustomerServiceRepQueueContent />
    </StaffErrorBoundary>
  );
}
