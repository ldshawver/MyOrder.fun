import { createContext, useContext, useEffect, type ReactNode, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import type { UserProfile } from "@workspace/api-client-react";
import { normalizeApplicationRole } from "@/lib/routingPolicy";

export const registerShiftQueryKey = ["register-active-shift"] as const;

type ShiftIdentity = { id: number; techId: number; tenantId: number; status: "active" };
type RegisterActivation = { scope: string; shiftId: number; tenantId: number };
export type RegisterActivationRef = RefObject<RegisterActivation | null>;

type RegisterMode = { shiftControlled: boolean; active: boolean };
const RegisterModeContext = createContext<RegisterMode>({ shiftControlled: false, active: false });

export function useRegisterMode() {
  return useContext(RegisterModeContext);
}

export function isShiftControlledCsr(user: Pick<UserProfile, "role" | "isConfiguredOwner">): boolean {
  return normalizeApplicationRole(user.role) === "csr" && user.isConfiguredOwner !== true;
}

export function isRegisterRoute(location: string): boolean {
  return /^\/(?:staff(?:\/orders|\/speed-order)?|orders(?:\/\d+)?|csr-settings(?:\/[^/]+)?)\/?$/.test(location);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readShift(payload: unknown, user: UserProfile): ShiftIdentity | null {
  if (!payload || typeof payload !== "object" || !("shift" in payload)) throw new Error("Invalid shift response");
  if (payload.shift === null) return null;
  const shift = payload.shift as Partial<ShiftIdentity> | undefined;
  // GET shifts/current already scopes by authenticated tenant and caller.
  // Match the returned operator and, when supplied, the profile's tenant too.
  if (!shift || !positiveId(shift.id) || shift.techId !== user.id || !positiveId(shift.tenantId)
      || (user.tenantId != null && shift.tenantId !== user.tenantId) || shift.status !== "active") {
    throw new Error("Cannot verify the active shift");
  }
  return { id: shift.id, techId: shift.techId, tenantId: shift.tenantId, status: "active" };
}

export function RegisterModeProvider({ user, sessionId, clerkUserId, orgId, getToken, activation, children }: {
  user: UserProfile;
  sessionId: string | null | undefined;
  clerkUserId: string | null | undefined;
  orgId: string | null | undefined;
  getToken: () => Promise<string | null>;
  activation: RegisterActivationRef;
  children: ReactNode;
}) {
  const [location, navigate] = useLocation();
  const shiftControlled = isShiftControlledCsr(user);
  const eligible = shiftControlled && user.isConfiguredOwner === false && user.isActive === true
    && user.status === "approved" && positiveId(user.id) && !!sessionId && !!clerkUserId && user.clerkId === clerkUserId;
  // No persisted global register flag. Cache entries cannot carry the mode into
  // a different Clerk session, operator or organization.
  const scope = eligible ? JSON.stringify([sessionId, clerkUserId, user.id, orgId ?? null, user.tenantId ?? null]) : "";
  const current = useQuery({
    queryKey: [...registerShiftQueryKey, scope],
    enabled: eligible,
    queryFn: async ({ signal }) => {
      const token = await getToken();
      if (!token) throw new Error("Could not verify shift authentication");
      const response = await fetch("/api/shifts/current", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        signal,
      });
      const payload: unknown = await response.json();
      if (!response.ok) throw Object.assign(new Error("Could not verify active shift"), { status: response.status, data: payload });
      return readShift(payload, user);
    },
    retry: false,
    staleTime: 10_000,
    refetchOnMount: "always",
    refetchOnReconnect: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const verified = eligible && current.isSuccess;
  const activeShift = verified ? current.data ?? null : null;

  useEffect(() => {
    // Unknown/error responses cannot enable register mode or count as a shift
    // ending. Clearing the entry only on verified null avoids a second login
    // redirect if an already-active shift temporarily loses its connection.
    if (!verified) return;
    if (!activeShift) {
      if (activation.current?.scope === scope) activation.current = null;
      return;
    }
    if (activation.current?.scope === scope && activation.current.shiftId === activeShift.id
      && activation.current.tenantId === activeShift.tenantId) return;
    activation.current = { scope, shiftId: activeShift.id, tenantId: activeShift.tenantId };
    // The ordinary sign-in landing page is /catalog. Also enter Orders after
    // a new shift is started on Shift Dashboard. Respect deliberate deep links
    // and never redirect repeatedly as the cashier navigates during the shift.
    if (location === "/catalog" || location === "/" || location === "/dashboard" || location === "/staff") {
      navigate("/staff/orders", { replace: true });
    }
  }, [verified, activeShift, scope, location, navigate, activation]);

  return <RegisterModeContext.Provider value={{ shiftControlled, active: !!activeShift }}>{children}</RegisterModeContext.Provider>;
}
