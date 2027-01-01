import { ZappyLoginCampaign } from "@/components/zappy-login-campaign";
import { RegisterOrderAttention } from "@/components/speed-order-navigation";
import { RegisterModeProvider, type RegisterActivationRef } from "@/components/register-mode";
import { SessionActivityGuard } from "@/components/session-activity-guard";
import { StaffSessionGuard } from "@/components/staff-session-guard";
import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { BrandProvider, useBrand } from "@/contexts/BrandContext";
import { CartProvider } from "@/contexts/CartContext";
import { Switch, Route, useLocation, Router as WouterRouter, Redirect } from "wouter";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { ClerkProvider, SignIn, Show, useClerk, useUser, useAuth } from "@clerk/react";
import { queryClient } from "./lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useGetCurrentUser, setAuthTokenGetter } from "@workspace/api-client-react";
import SensitiveScreen from "@/components/privacy/SensitiveScreen";
import NdaModal from "@/components/nda-modal";
import SessionWatermark from "@/components/session-watermark";
import Layout from "@/components/layout";
import { normalizeNotificationRole } from "@/hooks/usePushNotifications";
import { canAccessStaffRoute, normalizeApplicationRole } from "@/lib/routingPolicy";
import { getAccountApprovalScreenStatus } from "@/lib/accountApprovalError";
import ProfileCompletion from "@/components/ProfileCompletion";

import NotFound from "@/pages/not-found";
import PendingPage from "@/pages/pending";
import { luciferAuthAppearance, luciferAuthContrastCss } from "@/lib/luciferAuthAppearance";
import Home from "@/pages/home";
import PublicCatalog from "@/pages/public-catalog";
import WaitlistPage from "@/pages/waitlist";
import Terms from "@/pages/terms";
import Privacy from "@/pages/privacy";
import Dashboard from "@/pages/dashboard";
import Catalog from "@/pages/catalog";
import CatalogItemDetail from "@/pages/catalog-item";
import Orders from "@/pages/orders";
import OrderDetail from "@/pages/order-detail";
import PaymentHandoff from "@/pages/payment-handoff";
import NewOrder from "@/pages/new-order";
import SpeedOrder from "@/pages/speed-order";
import AiConcierge from "@/pages/ai-concierge";
import GlobalAdmin from "@/pages/global-admin";
import GlobalAdminOnboarding from "@/pages/global-admin/onboarding";
import GlobalAdminTenants from "@/pages/global-admin/tenants";
import GlobalAdminAudit from "@/pages/global-admin/audit";
import GlobalAdminIntegrations from "@/pages/global-admin/integrations";
import StaffQueue from "@/pages/staff";
import Notifications from "@/pages/notifications";
import Account from "@/pages/account";
import Profile from "@/pages/profile";
import Credits from "@/pages/credits";
import CsrSettings from "@/pages/csr-settings";
import AdminUsers from "@/pages/admin/users";
import MfaSetup from "@/pages/admin/mfa";
import AdminImport from "@/pages/admin/import";
import AdminInventory from "@/pages/admin/inventory";
import HolidaySettings from "@/pages/admin/holiday-settings";
import { HolidayStorefront } from "@/components/HolidayDecorations";
import StorefrontClosures from "@/pages/admin/storefront-closures";
import { StorefrontClosureNotice } from "@/components/StorefrontClosureNotice";
import AdminSettingsPage from "@/pages/admin/settings-page";
import OrderNotifications from "@/pages/admin/order-notifications";
import AdminEditCatalog from "@/pages/admin/edit-catalog";
import AdminCatalogueProducts from "@/pages/admin/catalogue-products";
import AdminReceipts from "@/pages/admin/receipts";
import AdminCloseouts from "@/pages/admin/closeouts";
import AdminFeedback from "@/pages/admin/feedback";
import AdminConciergeSettings from "@/pages/admin/concierge-settings";
import AdminCredits from "@/pages/admin/credits";
import AdminReports from "@/pages/admin/reports";
import AdminWebEditor from "@/pages/admin/web-editor";
import AdminVisualEditor from "@/pages/admin/visual-editor";
import AdminRolesPermissions from "@/pages/admin/roles-permissions";
import { GlobalCrawlerVisibility, TenantCrawlerVisibility } from "@/pages/crawler-visibility";

const clerkPubKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
const isClerkDevelopmentInstance = clerkPubKey?.startsWith("pk_test_");

const clerkProxyUrl = import.meta.env.PROD && !isClerkDevelopmentInstance
  ? (import.meta.env.VITE_CLERK_PROXY_URL ?? "").trim() || undefined
  : undefined;

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
const BASE_API = import.meta.env.BASE_URL.replace(/\/$/, "");

const normalizeAppRole = normalizeApplicationRole;

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || "/"
    : path;
}

if (!clerkPubKey) {
  throw new Error("Missing VITE_CLERK_PUBLISHABLE_KEY in .env file");
}

function AuthBrandWrapper({ children, registration = false }: { children: ReactNode; registration?: boolean }) {
  return (
    <main className="relative min-h-screen overflow-hidden bg-[#090909] px-4 py-10 text-white sm:px-6 sm:py-14">
      <style>{luciferAuthContrastCss}</style>
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(139,0,0,0.2),transparent_55%)]" />
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#8b0000] to-transparent" />
      <div className="relative mx-auto flex min-h-[calc(100vh-5rem)] w-full max-w-md flex-col items-center justify-center gap-7 sm:min-h-[calc(100vh-7rem)]">
        <img src="/lc-logo.webp" alt="Lucifer Cruz" className="h-auto w-48 object-contain sm:w-56" />
        <div className="text-center">
          <div className="mx-auto mb-5 h-px w-16 bg-[#8b0000]" />
          <h1 className="font-serif text-3xl tracking-wide text-white sm:text-4xl">
            {registration ? "Create your account" : "Sign into your account"}
          </h1>
          <p className="mt-3 text-sm tracking-[0.2em] text-[#c0c0c0]">18+ Adult Boutique</p>
        </div>
        <div className="w-full [&_.cl-rootBox]:mx-auto [&_.cl-rootBox]:w-full [&_.cl-cardBox]:w-full">
          {children}
        </div>
        {!registration && (
          <a
            href={`${basePath}/sign-up`}
            className="flex min-h-12 w-full items-center justify-center rounded-md border border-[#a00020] bg-[#8b0000] px-6 py-3 text-sm font-semibold tracking-wide text-white transition-colors hover:bg-[#a00020] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#dc143c]"
          >
            Create an Account
          </a>
        )}
        <a href="https://lucifercruz.com" target="_blank" rel="noopener noreferrer" className="text-sm text-[#c0c0c0] underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#dc143c]">
          Visit Lucifer Cruz
        </a>
        <p className="max-w-sm text-center text-xs leading-relaxed text-[#aaa49b]">
          For adults 18 and older. Age verification may be required before purchase.
        </p>
      </div>
    </main>
  );
}

function SignInPage({ orderId, attemptId }: { orderId?: string; attemptId?: string }) {
  return (
    <AuthBrandWrapper>
      <SignIn
        appearance={luciferAuthAppearance}
        routing="path"
        path={attemptId ? `${basePath}/pay-attempt/${attemptId}` : orderId ? `${basePath}/pay/${orderId}` : `${basePath}/sign-in`}
        signUpUrl={`${basePath}/sign-up`}
        forceRedirectUrl={attemptId ? `${basePath}/checkout/handoff/${attemptId}` : orderId ? `${basePath}/orders/${orderId}` : `${basePath}/catalog`}
      />
      <details className="mx-auto mt-4 max-w-sm rounded-lg border border-white/20 p-4 text-sm">
        <summary className="cursor-pointer font-medium">Forgot your password or locked out?</summary>
        <div className="mt-3 space-y-2 text-[#c0c0c0]">
          <p>For a password account, enter your email and choose Forgot password if offered. Enter any recovery code only in the sign-in form. If a temporary lock is shown, wait until it expires.</p>
          <p>If you sign in with Google or another provider, recover access with that provider and use the same sign-in button.</p>
          <p>For more help, use the support option in the sign-in form if available. Never share passwords, verification codes, authenticator secrets or backup codes with support.</p>
        </div>
      </details>
    </AuthBrandWrapper>
  );
}

function SignUpPage() {
  // All member registrations use the guided, email-verified flow that also
  // requires a validated profile photo and creates the access request.
  return <WaitlistPage />;
}

function ClerkQueryClientCacheInvalidator() {
  const { addListener } = useClerk();
  const queryClientInstance = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const unsubscribe = addListener(({ user }) => {
      const userId = user?.id ?? null;

      if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== userId) {
        queryClientInstance.clear();
      }

      prevUserIdRef.current = userId;
    });

    return unsubscribe;
  }, [addListener, queryClientInstance]);

  return null;
}

function canUseVisualEditor(role: string | null | undefined): boolean {
  const normalized = role?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return normalized === "global_admin" || normalized === "admin" || normalized === "tenant_admin";
}

function HomeRedirect() {
  return (
    <>
      <Show when="signed-in">
        <Redirect to="/catalog" />
      </Show>
      <Show when="signed-out">
        <Home />
      </Show>
    </>
  );
}

function SignedOutCatalog() {
  const { branding, publicBrandLoading } = useBrand();
  if (publicBrandLoading) return <LoadingScreen />;
  if (branding.customer.displayName.trim().toLowerCase() !== "lucifer cruz" && window.location.hostname !== "myorder.fun") {
    return <Redirect to="/waitlist" />;
  }
  return <PublicCatalog />;
}

/** Legacy customer URLs have one canonical mutable cart: /cart. */
function LegacyCartRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => {
    setLocation(`/cart${window.location.search}`, { replace: true });
  }, [setLocation]);
  return null;
}

const LoadingScreen = () => (
  <BrandedLoadingScreen />
);

function BrandedLoadingScreen() {
  const { branding } = useBrand();
  return <div
    className="h-screen w-full flex flex-col items-center justify-center gap-4"
    style={{ background: "#0A0000" }}
  >
    <img
      src={branding.customer.logoUrl}
      alt={branding.customer.displayName}
      className="h-20 w-auto object-contain animate-pulse"
    />
    <div className="text-xs font-mono tracking-[0.3em] uppercase" style={{ color: "#555" }}>
      Loading...
    </div>
  </div>;
}

function useSessionLogger(_userEmail: string) {
  const [location] = useLocation();
  const { getToken } = useAuth();
  const lastPageRef = useRef<string>("");

  useEffect(() => {
    if (location === lastPageRef.current) return;

    lastPageRef.current = location;

    getToken()
      .then((token) => {
        if (!token) return;

        return fetch(`${BASE_API}/api/session/log`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ page: location, action: "page_view" }),
        });
      })
      .catch(() => {});
  }, [location, getToken]);
}

function AuthErrorScreen({
  onSignOut,
  onRetry,
  message,
}: {
  onSignOut: () => void;
  onRetry: () => void;
  message?: string;
}) {
  const { branding } = useBrand();
  return (
    <div
      className="h-screen w-full flex flex-col items-center justify-center gap-6"
      style={{ background: "#0A0000" }}
    >
      <img src={branding.customer.logoUrl} alt={branding.customer.displayName} className="h-16 w-auto object-contain" />
      <div className="text-center flex flex-col gap-1">
        <p className="text-sm font-mono" style={{ color: "#C0C0C0" }}>
          Unable to load your account.
        </p>
        <p className="text-xs font-mono" style={{ color: "#444" }}>
          {message ?? "The server could not verify your session."}
        </p>
      </div>
      <div className="flex gap-3">
        <button
          onClick={onRetry}
          className="px-4 py-2 rounded-lg text-xs font-mono tracking-widest uppercase"
          style={{
            background: "rgba(255,255,255,0.06)",
            color: "#C0C0C0",
            border: "1px solid rgba(255,255,255,0.1)",
          }}
        >
          Retry
        </button>
        <button
          onClick={onSignOut}
          className="px-4 py-2 rounded-lg text-xs font-mono tracking-widest uppercase"
          style={{ background: "#8B0000", color: "#C0C0C0" }}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

function AuthenticatedApp({ registerActivation }: { registerActivation: RegisterActivationRef }) {
  const { isLoaded: clerkLoaded, isSignedIn, user: clerkUser } = useUser();
  const { signOut } = useClerk();
  const { getToken, sessionId, orgId } = useAuth();
  const [authTokenReady, setAuthTokenReady] = useState(false);
  const { setBranding } = useBrand();

  useEffect(() => {
    let cancelled = false;

    setAuthTokenReady(false);

    if (!clerkLoaded || isSignedIn !== true) {
      return;
    }

    setAuthTokenGetter(() => getToken());

    getToken()
      .then((token) => {
        if (!cancelled) setAuthTokenReady(Boolean(token));
      })
      .catch(() => {
        if (!cancelled) setAuthTokenReady(false);
      });

    return () => {
      cancelled = true;
      setAuthTokenGetter(null);
    };
  }, [clerkLoaded, isSignedIn, getToken]);

  const {
    data: user,
    isLoading,
    isError,
    error,
  } = useGetCurrentUser({
    query: {
      queryKey: ["getCurrentUser"],
      enabled: clerkLoaded && isSignedIn === true && authTokenReady,
      retry: (failureCount: number, err: unknown) => {
        const e = err as { status?: number };
        if (e?.status === 403) return false;
        return failureCount < 3;
      },
      retryDelay: 800,
    },
  });

  const clerkEmail = clerkUser?.primaryEmailAddress?.emailAddress;

  useEffect(() => {
    let cancelled = false;
    if (!authTokenReady || !user) return;
    getToken()
      .then((token) => fetch("/api/branding", { headers: token ? { Authorization: `Bearer ${token}` } : {} }))
      .then((response) => response.ok ? response.json() : null)
      .then((branding) => { if (!cancelled && branding) setBranding(branding); })
      .catch(() => { /* platform defaults remain active */ });
    return () => { cancelled = true; };
  }, [authTokenReady, getToken, setBranding, user]);

  const [disclaimerFor, setDisclaimerFor] = useState<string | null>(null);
  const [disclaimer, setDisclaimer] = useState<{ text: string; version: number; required: boolean } | null>(null);
  const [disclaimerLoading, setDisclaimerLoading] = useState(false);
  const [disclaimerAccepting, setDisclaimerAccepting] = useState(false);
  const [disclaimerError, setDisclaimerError] = useState<string | null>(null);

  const qc = useQueryClient();
  const [midSessionStatus, setMidSessionStatus] = useState<"pending" | "rejected" | null>(null);

  useEffect(() => {
    const cache = qc.getQueryCache();

    return cache.subscribe((event) => {
      if (event.type !== "updated") return;
      if (event.query.state.status !== "error") return;

      const queryKey = event.query.queryKey as unknown[];
      if (queryKey[0] === "getCurrentUser") return;

      const err = event.query.state.error as { status?: number; data?: { code?: string } } | null;
      const approvalStatus = getAccountApprovalScreenStatus(err);
      if (approvalStatus) setMidSessionStatus(approvalStatus);
    });
  }, [qc]);

  useSessionLogger(user?.email ?? "");

  useEffect(() => {
    let cancelled = false;
    setDisclaimerFor(null);
    if (!user || normalizeAppRole(user.role) !== "user") {
      setDisclaimer(null);
      return;
    }
    setDisclaimerLoading(true);
    setDisclaimerError(null);
    getToken()
      .then((token) => fetch("/api/customer/disclaimer", { headers: token ? { Authorization: `Bearer ${token}` } : {} }))
      .then(async (res) => {
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Failed to load disclaimer");
        return res.json() as Promise<{ text: string; version: number; required: boolean }>;
      })
      .then((data) => { if (!cancelled) { setDisclaimer(data.required ? data : null);setDisclaimerFor(`${user.id}:${sessionId??""}`); } })
      .catch((err) => { if (!cancelled) setDisclaimerError(err instanceof Error ? err.message : "Failed to load disclaimer"); })
      .finally(() => { if (!cancelled) setDisclaimerLoading(false); });
    return () => { cancelled = true; };
  }, [getToken, user, sessionId]);

  async function acceptDisclaimer() {
    if (!disclaimer) return;
    setDisclaimerAccepting(true);
    setDisclaimerError(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/customer/disclaimer/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ version: disclaimer.version }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Failed to accept disclaimer");
      setDisclaimer(null);
    } catch (err) {
      setDisclaimerError(err instanceof Error ? err.message : "Failed to accept disclaimer");
    } finally {
      setDisclaimerAccepting(false);
    }
  }

  async function refreshCurrentUser() {
    await qc.invalidateQueries({ queryKey: ["getCurrentUser"] });
    await qc.refetchQueries({ queryKey: ["getCurrentUser"] });

    const state = qc.getQueryState(["getCurrentUser"]);
    if (state?.status === "error") {
      throw new Error("Failed to check status");
    }
  }

  async function handleCheckStatus() {
    await refreshCurrentUser();
  }

  async function handleMidSessionCheckStatus() {
    setMidSessionStatus(null);
    await refreshCurrentUser();
  }

  if (midSessionStatus) {
    return (
      <PendingPage
        status={midSessionStatus}
        userEmail={user?.email ?? clerkEmail}
        onCheckStatus={midSessionStatus === "pending" ? handleMidSessionCheckStatus : undefined}
      />
    );
  }

  if (!clerkLoaded || !authTokenReady || isLoading || disclaimerLoading) return <LoadingScreen />;

  if (isError) {
    const err = error as { status?: number; data?: { code?: string; error?: string } } | null;
    const approvalStatus = getAccountApprovalScreenStatus(err);

    if (approvalStatus === "rejected") {
      return <PendingPage status="rejected" userEmail={clerkEmail} />;
    }
    if (approvalStatus === "pending") {
      return <PendingPage status="pending" userEmail={clerkEmail} onCheckStatus={handleCheckStatus} />;
    }

    return (
      <AuthErrorScreen
        message={err?.status === 403 ? (err.data?.error ?? "Your account is not authorized to access this resource.") : undefined}
        onSignOut={() => signOut(() => window.location.replace(`${basePath}/sign-in`))}
        onRetry={() => refreshCurrentUser().catch(() => {})}
      />
    );
  }

  if (!user) return <Redirect to="/sign-in" />;

  const normalizedRole = normalizeNotificationRole(user.role);
  const isGlobalAdmin = normalizedRole === "global_admin";
  const isAdmin = normalizedRole === "admin" || isGlobalAdmin;
  const isStaff = canAccessStaffRoute(user.role);
  const appRole = normalizeAppRole(user.role);


  const privacyUser = user as typeof user & { privacyModeEnabled?: boolean; sensitiveScreensProtectionEnabled?: boolean; watermarkSensitiveScreens?: boolean; privacyBlurOnBackground?: boolean; privacyPrintBlockingEnabled?: boolean; tenantName?: string | null; companyName?: string | null };
  const privacySettings = {
    privacyModeEnabled: privacyUser.privacyModeEnabled ?? true,
    sensitiveScreensProtectionEnabled: privacyUser.sensitiveScreensProtectionEnabled ?? true,
    watermarkSensitiveScreens: privacyUser.watermarkSensitiveScreens ?? true,
    blurOnBackground: privacyUser.privacyBlurOnBackground ?? true,
    printBlockingEnabled: privacyUser.privacyPrintBlockingEnabled ?? true,
  };
  const protect = (node: ReactNode) => (
    <SensitiveScreen userEmail={user.email} userRole={user.role} tenantName={privacyUser.tenantName ?? privacyUser.companyName ?? null} {...privacySettings}>
      {node}
    </SensitiveScreen>
  );

  if ((user.status === "pending" || user.status === "rejected") && !user.isConfiguredOwner && !isAdmin) {
    return (
      <PendingPage
        status={user.status}
        userEmail={user.email}
        onCheckStatus={user.status === "pending" ? handleCheckStatus : undefined}
      />
    );
  }

  if (user.profileCompletionRequired) {
    return (
      <ProfileCompletion
        user={user}
        onSaved={refreshCurrentUser}
        onSignOut={() => signOut(() => window.location.replace(`${basePath}/sign-in`))}
      />
    );
  }

  const attentionScope = isStaff && sessionId ? `${sessionId}:${user.id}:${orgId ?? ""}` : "";
  return (
    <>
      {disclaimer && <NdaModal userEmail={user.email} text={disclaimer.text} version={disclaimer.version} accepting={disclaimerAccepting} error={disclaimerError} onAccept={acceptDisclaimer} />}
      {!disclaimer && !disclaimerError && (appRole !== "user" || disclaimerFor === `${user.id}:${sessionId??""}`) && sessionId && user.tenantId && <ZappyLoginCampaign key={`${sessionId}:${user.id}:${user.tenantId}`} scope={`${sessionId}:${user.id}:${user.tenantId}`} />}
      <SessionWatermark email={user.email} />
      <RegisterOrderAttention key={attentionScope} scope={attentionScope}>
      <RegisterModeProvider user={user} sessionId={sessionId} clerkUserId={clerkUser?.id} orgId={orgId} getToken={getToken} activation={registerActivation}>
      <Layout user={user}>
        <Switch>
          <Route path="/dashboard" component={Dashboard} />

          <Route path="/catalogue"><Redirect to="/catalog" /></Route>
          <Route path="/catalog" component={Catalog} />
          <Route path="/catalog/:id" component={CatalogItemDetail} />

          <Route path="/orders" component={Orders} />
          <Route path="/cart" component={NewOrder} />
          <Route path="/checkout" component={NewOrder} />
          <Route path="/checkout/handoff/:id">{({ id }) => /^[1-9]\d{0,9}$/.test(id) ? protect(<PaymentHandoff attemptId={Number(id)} />) : <Redirect to="/catalog" />}</Route>
          <Route path="/order-workspace" component={LegacyCartRedirect} />
          <Route path="/orders/new" component={LegacyCartRedirect} />
          <Route path="/orders/:id">{() => protect(<OrderDetail />)}</Route>

          <Route path="/ai-concierge" component={AiConcierge} />

          {/* Keep this direct route ahead of conditional route fragments. Wouter's
              Switch treats a fragment as a candidate, which previously shadowed
              /staff for supervisor and admin sessions. */}
          {isStaff && <Route path="/staff/orders">{() => protect(<Orders />)}</Route>}
          {isStaff && <Route path="/staff/speed-order">{() => protect(<SpeedOrder />)}</Route>}
          {isStaff && <Route path="/staff">{() => protect(<StaffQueue />)}</Route>}

          {appRole === "global_admin" && (
            <>
              <Route path="/global-admin" component={GlobalAdmin} />
              <Route path="/global-admin/onboarding" component={GlobalAdminOnboarding} />
              <Route path="/global-admin/tenants" component={GlobalAdminTenants} />
              <Route path="/global-admin/audit" component={GlobalAdminAudit} />
              <Route path="/global-admin/integrations" component={GlobalAdminIntegrations} />
              <Route path="/global-admin/crawler-visibility" component={GlobalCrawlerVisibility} />
            </>
          )}

          {isStaff && <Route path="/admin/inventory">{() => protect(<AdminInventory />)}</Route>}
          {isStaff && <Route path="/admin/catalogue-products">{() => protect(<AdminCatalogueProducts />)}</Route>}
          {["global_admin", "admin", "tenant_admin"].includes(user.role?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "") &&
            <Route path="/admin/settings/crawler-visibility">{() => protect(<TenantCrawlerVisibility />)}</Route>}

          {["global_admin", "admin", "supervisor"].includes(appRole) &&
            <Route path="/admin/settings/holiday-decorations">{() => protect(<HolidaySettings />)}</Route>}
          {["global_admin", "admin", "supervisor"].includes(appRole) &&
            <Route path="/admin/settings/store-closures">{() => protect(<StorefrontClosures />)}</Route>}
          {["global_admin", "admin", "supervisor"].includes(appRole) &&
            <Route path="/admin/concierge-settings">{() => <AdminConciergeSettings role={appRole} tenantId={user.tenantId} />}</Route>}
          {["global_admin", "admin"].includes(appRole) && (
            <>
              <Route path="/admin/users">{() => protect(<AdminUsers />)}</Route>
              <Route path="/admin/roles-permissions">{() => protect(<AdminRolesPermissions />)}</Route>
              <Route path="/admin/mfa" component={MfaSetup} />
              <Route path="/admin/import" component={AdminImport} />
              <Route path="/admin/settings">{() => protect(<AdminSettingsPage />)}</Route>
              <Route path="/admin/order-notifications">{() => protect(<OrderNotifications />)}</Route>
              <Route path="/admin/edit-catalog" component={AdminEditCatalog} />
              <Route path="/admin/receipts">{() => protect(<AdminReceipts />)}</Route>
              <Route path="/admin/closeouts" component={AdminCloseouts} />
              <Route path="/admin/feedback" component={AdminFeedback} />
              <Route path="/admin/credits" component={AdminCredits} />
              <Route path="/admin/reports">{() => protect(<AdminReports />)}</Route>
              <Route path="/admin/web-editor" component={AdminWebEditor} />

              {canUseVisualEditor(user.role) && (
                <>
                  <Route path="/admin/visual-editor/:pageId/preview" component={AdminVisualEditor} />
                  <Route path="/admin/visual-editor/:pageId" component={AdminVisualEditor} />
                  <Route path="/admin/visual-editor" component={AdminVisualEditor} />
                </>
              )}
            </>
          )}

          {appRole === "supervisor" && (
            <>
              <Route path="/admin/users">{() => protect(<AdminUsers />)}</Route>
              <Route path="/admin/closeouts">{() => protect(<AdminCloseouts />)}</Route>
              <Route path="/admin/feedback" component={AdminFeedback} />
            </>
          )}

          {isStaff && (
            <>
              <Route path="/csr-settings" component={CsrSettings} />
              <Route path="/csr-settings/:section" component={CsrSettings} />
            </>
          )}

          <Route path="/notifications" component={Notifications} />
          <Route path="/account">{() => protect(<Account />)}</Route>
          <Route path="/profile">{() => protect(<Profile />)}</Route>
          <Route path="/credits" component={Credits} />
          <Route component={NotFound} />
        </Switch>
      </Layout>
      </RegisterModeProvider>
      </RegisterOrderAttention>
    </>
  );
}

function Router() {
  // Keep activation scoped across the public catalogue/authenticated route boundary.
  const registerActivation = useRef<NonNullable<RegisterActivationRef["current"]> | null>(null);
  return (
    <Switch>
      <Route path="/" component={HomeRedirect} />
      <Route path="/terms-of-service" component={Terms} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/sign-in/*?"><SignInPage /></Route>
      <Route path="/pay-attempt/:id/*?">{({ id }) => /^[1-9]\d{0,9}$/.test(id) ? <>
        <Show when="signed-in"><Redirect to={`/checkout/handoff/${id}`} /></Show>
        <Show when="signed-out"><SignInPage attemptId={id} /></Show>
      </> : <Redirect to="/catalog" />}</Route>
      <Route path="/pay/:id/*?">{({ id }) => /^[1-9]\d{0,9}$/.test(id) ? <>
        <Show when="signed-in"><Redirect to={`/orders/${id}`} /></Show>
        <Show when="signed-out"><SignInPage orderId={id} /></Show>
      </> : <Redirect to="/catalog" />}</Route>
      <Route path="/sign-up/*?" component={SignUpPage} />
      <Route path="/waitlist/*?" component={WaitlistPage} />
      <Route path="/catalog">
        <Show when="signed-in"><AuthenticatedApp registerActivation={registerActivation} /></Show>
        <Show when="signed-out"><SignedOutCatalog /></Show>
      </Route>
      <Route path="/onboarding">
        <Redirect to="/waitlist" />
      </Route>
      <Route path="/pending">
        <Show when="signed-in">
          <PendingPage />
        </Show>
        <Show when="signed-out">
          <Redirect to="/waitlist" />
        </Show>
      </Route>
      <Route>
        <Show when="signed-in">
          <AuthenticatedApp registerActivation={registerActivation} />
        </Show>
        <Show when="signed-out">
          <Redirect to="/waitlist" />
        </Show>
      </Route>
    </Switch>
  );
}

function ClerkAuthTokenSetter() {
  const { getToken } = useAuth();

  useEffect(() => {
    setAuthTokenGetter(() => getToken());
    return () => setAuthTokenGetter(null);
  }, [getToken]);

  return null;
}

function ClerkProviderWithRoutes() {
  const [, setLocation] = useLocation();

  return (
    <ClerkProvider
      publishableKey={clerkPubKey}
      proxyUrl={clerkProxyUrl}
      routerPush={(to) => setLocation(stripBase(to))}
      routerReplace={(to) => setLocation(stripBase(to), { replace: true })}
    >
      <CartProvider>
        <QueryClientProvider client={queryClient}>
          <ClerkAuthTokenSetter />
          <ClerkQueryClientCacheInvalidator />
          {/* The server locks staff API calls until the signed-in session is claimed.
              Claim first, then allow the general guard to verify /api/users/me. */}
          <StaffSessionGuard>
            <SessionActivityGuard>
              <StorefrontClosureNotice />
              <HolidayStorefront><Router /></HolidayStorefront>
            </SessionActivityGuard>
          </StaffSessionGuard>
        </QueryClientProvider>
      </CartProvider>
    </ClerkProvider>
  );
}

class ClerkInitializationBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Clerk initialization failed", error, info);
  }

  render() {
    if (this.state.failed) {
      return <ClerkInitializationError />;
    }

    return this.props.children;
  }
}

export function ClerkInitializationError() {
  return (
    <main className="min-h-screen bg-background text-foreground flex items-center justify-center p-6">
      <section
        role="alert"
        className="w-full max-w-lg rounded-2xl border border-destructive/40 bg-card p-6 shadow-xl"
      >
        <h1 className="text-xl font-semibold">Authentication unavailable</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Clerk could not initialize. Reload the page or contact support if the problem continues.
        </p>
        <p className="mt-4 font-mono text-xs text-destructive">
          CLERK_INITIALIZATION_FAILED
        </p>
      </section>
    </main>
  );
}

function App() {
  return (
    <BrandProvider>
      <TooltipProvider>
        <WouterRouter base={basePath}>
          <ClerkInitializationBoundary>
            <ClerkProviderWithRoutes />
          </ClerkInitializationBoundary>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </BrandProvider>
  );
}

export default App;
