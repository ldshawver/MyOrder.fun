import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useLocation } from "wouter";
import { isRegisterRoute, useRegisterMode } from "@/components/register-mode";
import { useHistoryState } from "wouter/use-browser-location";
import { Button } from "@/components/ui/button";
import { useOrderEvents } from "@/hooks/useOrderEvents";

export const speedOrderEntry = { fromSpeedOrder: true } as const;

export function useSpeedOrderEntry() {
  const [location] = useLocation();
  const mode = useRegisterMode();
  const historyEntry = useHistoryState<Partial<typeof speedOrderEntry> | null>()?.fromSpeedOrder === true;
  return (mode.shiftControlled ? mode.active && isRegisterRoute(location) : historyEntry) ? speedOrderEntry : undefined;
}

export function BackToSpeedOrder() {
  const entry = useSpeedOrderEntry();
  if (!entry) return null;
  return (
    <Button variant="outline" asChild>
      <Link href="/staff/speed-order"><ArrowLeft /> Back to Speed Order</Link>
    </Button>
  );
}

type Attention = { unreadIds: number[]; viewedIds: number[] };
const emptyAttention: Attention = { unreadIds: [], viewedIds: [] };
const closedOrderStates = new Set(["completed", "closed_for_payment_review", "cancelled", "canceled", "refunded", "archived", "voided", "failed"]);

function loadAttention(storageKey: string): Attention {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null") as Partial<Attention> | null;
    const ids = (value: unknown) => Array.isArray(value)
      ? value.filter((id): id is number => Number.isSafeInteger(id) && id > 0)
      : [];
    return { unreadIds: ids(saved?.unreadIds), viewedIds: ids(saved?.viewedIds).slice(-500) };
  } catch {
    return emptyAttention;
  }
}

const OrderAttentionContext = createContext({
  unreadIds: emptyAttention.unreadIds,
  markViewed: (_id: number) => {},
});

export function useOrderAttention() {
  return useContext(OrderAttentionContext);
}

export function RegisterOrderAttention({ children, scope }: { children: ReactNode; scope: string }) {
  const storageKey = `myorder:register-order-attention:${scope}`;
  const [attention, setAttention] = useState(() => scope ? loadAttention(storageKey) : emptyAttention);

  useEffect(() => {
    if (!scope) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify(attention)); } catch { /* keep in-memory state */ }
  }, [attention, scope, storageKey]);

  const markViewed = useCallback((id: number) => {
    if (!scope) return;
    setAttention(current => current.viewedIds.includes(id) ? current : {
      unreadIds: current.unreadIds.filter(unreadId => unreadId !== id),
      viewedIds: [...current.viewedIds, id].slice(-500),
    });
  }, [scope]);

  useOrderEvents(event => {
    const id = event.orderId;
    if (event.type === "order.assigned" && event.routeSource !== "supervisor_override") {
      setAttention(current => current.viewedIds.includes(id) || current.unreadIds.includes(id)
        ? current : { ...current, unreadIds: [...current.unreadIds, id] });
    } else if (event.type === "order.updated" && (closedOrderStates.has(event.status) || event.reason === "reassigned")) {
      setAttention(current => current.unreadIds.includes(id)
        ? { ...current, unreadIds: current.unreadIds.filter(unreadId => unreadId !== id) } : current);
    }
  }, !!scope);

  return <OrderAttentionContext.Provider value={{ unreadIds: attention.unreadIds, markViewed }}>{children}</OrderAttentionContext.Provider>;
}
