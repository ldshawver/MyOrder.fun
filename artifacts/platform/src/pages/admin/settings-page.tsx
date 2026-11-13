import { useState, useEffect } from "react";
import { useAuth } from "@clerk/react";
import { Settings, Save, RefreshCw, CheckCircle2, Eye, EyeOff, ShoppingBag, Bug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { resolveBranding, type ResolvedBranding } from "@/lib/branding";
import { getScreenCaptureDetector, screenCaptureDetectionLimitation, startMyOrderScreenCapture } from "@/lib/screenCaptureDetection";
import type { ScreenPrivacyMode } from "@/lib/screenPrivacyPolicy";


type BusinessAddress = {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  region?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

type TenantBusinessSettings = {
  version: number;
  legalBusinessName: string | null;
  publicBusinessName: string;
  appName: string;
  websiteUrl: string | null;
  storefrontUrl: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  businessAddress: BusinessAddress;
  timezone: string;
  defaultCurrency: string;
  businessDescription: string | null;
};

const EMPTY_BUSINESS: TenantBusinessSettings = {
  version: 1,
  legalBusinessName: null,
  publicBusinessName: "",
  appName: "",
  websiteUrl: null,
  storefrontUrl: null,
  supportEmail: null,
  supportPhone: null,
  businessAddress: {},
  timezone: "America/Los_Angeles",
  defaultCurrency: "USD",
  businessDescription: null,
};

type CatalogDiagnostics = { summary?: Record<string, unknown>; items?: Array<{ id: number; name: string; missingFields?: string[]; filteredBecause?: string[]; isAvailable?: boolean; alavontName?: string | null; luciferCruzName?: string | null }> };
type PayPalStatus = {
  enabled: boolean;
  environment: "sandbox" | "live" | "disabled" | "invalid";
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  webhookIdConfigured: boolean;
  wallet: string;
  advancedCards: string;
  vault: string;
  connection: string;
};
type UberDirectSettings = {
  enabled: boolean; environment: "sandbox" | "production"; customerId: string | null; clientId: string | null;
  clientSecret: { configured: boolean }; webhookSigningKey: { configured: boolean };
  pickupLocationId: number | null; pickupLatitude: number | null; pickupLongitude: number | null;
  externalStoreId: string | null; pickupWindowMinutes: number | null; dropoffWindowMinutes: number | null;
  quoteConfigurationComplete: boolean; dispatchEnabled: boolean;
  pickupLocations: Array<{ id: number; name: string; type: string; eligible: boolean }>;
};
const EMPTY_UBER: UberDirectSettings = { enabled: false, environment: "sandbox", customerId: null, clientId: null, clientSecret: { configured: false }, webhookSigningKey: { configured: false }, pickupLocationId: null, pickupLatitude: null, pickupLongitude: null, externalStoreId: null, pickupWindowMinutes: null, dropoffWindowMinutes: null, quoteConfigurationComplete: false, dispatchEnabled: false, pickupLocations: [] };
type PickupHours = { dayOfWeek: number; intervals: Array<{ open: string; close: string }> };
type PickupException = { date: string; closed: boolean; intervals?: Array<{ open: string; close: string }>; label?: string };
type PickupSchedule = { timeZone: string; weeklyHours: PickupHours[]; exceptions: PickupException[]; slotMinutes: 10 | 15 | 20 | 30 | 45 | 60; maxAdvanceDays: number; version: number };
type PickupAdminLocation = { id: number; name: string; type: string; isActive: boolean; schedule: (PickupSchedule & { updatedAt: string }) | null };
const emptyPickupSchedule = (timeZone = "America/Los_Angeles"): PickupSchedule => ({ timeZone, weeklyHours: [], exceptions: [], slotMinutes: 30, maxAdvanceDays: 14, version: 1 });
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function normalizeClock(value: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}` : "";
}

function formatClockLabel(value: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return "not set";
  const hour = Number(match[1]);
  return `${hour % 12 || 12}:${match[2]} ${hour >= 12 ? "PM" : "AM"}`;
}

function describePickupInterval(open: string, close: string): string {
  if (!open || !close) return "Choose an opening and closing time";
  if (open === close) return "Opening and closing times must differ";
  return `${formatClockLabel(open)}–${formatClockLabel(close)}${close <= open ? " next day" : ""}`;
}

function normalizePickupSchedule(draft: PickupSchedule): PickupSchedule {
  return {
    ...draft,
    weeklyHours: draft.weeklyHours.map(day => ({
      ...day,
      intervals: day.intervals.map(interval => ({ open: normalizeClock(interval.open), close: normalizeClock(interval.close) })),
    })),
    exceptions: draft.exceptions.map(exception => ({
      ...exception,
      intervals: exception.intervals?.map(interval => ({ open: normalizeClock(interval.open), close: normalizeClock(interval.close) })),
    })),
  };
}

type AdminSettings = {
  menuImportEnabled: boolean;
  showOutOfStock: boolean;
  enabledProcessors: string[];
  checkoutConversionPreview: boolean;
  merchantImageEnabled: boolean;
  autoPrintOnPayment: boolean;
  receiptTemplateStyle: string;
  labelTemplateStyle: string;
  purgeMode: string;
  purgeDelayHours: number;
  keepAuditToken: boolean;
  keepFailedPaymentLogs: boolean;
  receiptLineNameMode: string;
  wcStoreUrl: string;
  wcConsumerKeySet: boolean;
  wcConsumerSecretSet: boolean;
  wcWebhookSecretSet: boolean;
  wcEnabled: boolean;
  aiConciergePrompt: string | null;
  aiConciergePromptIsDefault: boolean;
  catalogBannerImages: string[];
  privacyModeEnabled: boolean;
  sensitiveScreensProtectionEnabled: boolean;
  watermarkSensitiveScreens: boolean;
  privacyBlurOnBackground: boolean;
  privacyPrintBlockingEnabled: boolean;
  privacyProtectedRoles: string[];
  screenPrivacyMode: ScreenPrivacyMode;
  customerDisclaimerText: string;
  customerDisclaimerVersion: number;
};

const AI_PROMPT_MAX_CHARS = 8000;
const MAX_BANNER_DATA_URL_LENGTH = 250_000;

async function compressBannerImage(file: File): Promise<string> {
  const supportedTypes = ["image/jpeg", "image/png", "image/webp"];
  if (!supportedTypes.includes(file.type)) {
    throw new Error("Choose a PNG, JPG, or WebP image.");
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error("Choose an image smaller than 12 MB.");
  }

  const bitmap = await createImageBitmap(file);
  try {
    let scale = Math.min(1, 1600 / bitmap.width, 900 / bitmap.height);
    const qualities = [0.86, 0.76, 0.66, 0.56];
    for (let resizeAttempt = 0; resizeAttempt < 5; resizeAttempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Your browser could not process this image.");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      for (const quality of qualities) {
        let dataUrl = canvas.toDataURL("image/webp", quality);
        if (!dataUrl.startsWith("data:image/webp;base64,")) {
          dataUrl = canvas.toDataURL("image/jpeg", quality);
        }
        if (dataUrl.length <= MAX_BANNER_DATA_URL_LENGTH) return dataUrl;
      }
      scale *= 0.8;
    }
  } finally {
    bitmap.close();
  }
  throw new Error("This image is too detailed to fit. Choose a smaller image.");
}

const PAYMENT_PROCESSORS = [
  { id: "paypal", label: "PayPal" },
  { id: "cash", label: "Cash" },
];

const DEFAULTS: AdminSettings = {
  menuImportEnabled: true,
  showOutOfStock: false,
  enabledProcessors: ["paypal"],
  checkoutConversionPreview: false,
  merchantImageEnabled: true,
  autoPrintOnPayment: false,
  receiptTemplateStyle: "standard",
  labelTemplateStyle: "standard",
  purgeMode: "delayed",
  purgeDelayHours: 72,
  keepAuditToken: true,
  keepFailedPaymentLogs: true,
  receiptLineNameMode: "lucifer_only",
  wcStoreUrl: "",
  wcConsumerKeySet: false,
  wcConsumerSecretSet: false,
  wcWebhookSecretSet: false,
  wcEnabled: true,
  aiConciergePrompt: null,
  aiConciergePromptIsDefault: true,
  catalogBannerImages: ["/banners/banner1.png", "/banners/banner2.png", "/banners/banner3.png"],
  privacyModeEnabled: true,
  sensitiveScreensProtectionEnabled: true,
  watermarkSensitiveScreens: true,
  privacyBlurOnBackground: true,
  privacyPrintBlockingEnabled: true,
  privacyProtectedRoles: ["user", "csr", "supervisor", "admin", "global_admin"],
  screenPrivacyMode: "off",
  customerDisclaimerText: "Before using MyOrder.fun, you confirm that you are authorized to access this customer account, that the information you provide is accurate, and that you agree to follow all applicable terms, privacy, ordering, pickup, and payment policies.",
  customerDisclaimerVersion: 1,
};

export default function AdminSettingsPage() {
  const { getToken } = useAuth();
  const [settings, setSettings] = useState<AdminSettings>(DEFAULTS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [captureTestMessage, setCaptureTestMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bannerUploadIndex, setBannerUploadIndex] = useState<number | null>(null);
  const [bannerUploadError, setBannerUploadError] = useState<string | null>(null);

  // WooCommerce credential form state (separate from general settings)
  const [wcStoreUrl, setWcStoreUrl] = useState("");
  const [wcKey, setWcKey] = useState("");
  const [wcSecret, setWcSecret] = useState("");
  const [wcWebhookSecret, setWcWebhookSecret] = useState("");
  const [showWcSecret, setShowWcSecret] = useState(false);
  const [wcSaving, setWcSaving] = useState(false);
  const [wcSaved, setWcSaved] = useState(false);
  const [wcError, setWcError] = useState<string | null>(null);
  const [wcTesting, setWcTesting] = useState(false);
  const [wcTestResult, setWcTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [diagnostics, setDiagnostics] = useState<CatalogDiagnostics | null>(null);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [paypalStatus, setPayPalStatus] = useState<PayPalStatus | null>(null);
  const [paypalTesting, setPayPalTesting] = useState(false);
  const [paypalEnabled, setPayPalEnabled] = useState(false);
  const [paypalEnvironment, setPayPalEnvironment] = useState<"sandbox" | "live">("sandbox");
  const [paypalClientId, setPayPalClientId] = useState("");
  const [paypalClientSecret, setPayPalClientSecret] = useState("");
  const [paypalWebhookId, setPayPalWebhookId] = useState("");
  const [paypalSaving, setPayPalSaving] = useState(false);
  const [paypalMessage, setPayPalMessage] = useState<string | null>(null);
  const [uber, setUber] = useState<UberDirectSettings>(EMPTY_UBER);
  const [uberClientSecret, setUberClientSecret] = useState("");
  const [uberWebhookKey, setUberWebhookKey] = useState("");
  const [uberSaving, setUberSaving] = useState(false);
  const [uberTesting, setUberTesting] = useState<"connection" | "quote" | null>(null);
  const [uberDestination, setUberDestination] = useState("");
  const [uberMessage, setUberMessage] = useState<string | null>(null);
  const [pickupLocations, setPickupLocations] = useState<PickupAdminLocation[]>([]);
  const [pickupLocationId, setPickupLocationId] = useState<number | null>(null);
  const [pickupDraft, setPickupDraft] = useState<PickupSchedule>(emptyPickupSchedule());
  const [pickupSaving, setPickupSaving] = useState(false);
  const [pickupMessage, setPickupMessage] = useState<string | null>(null);

  const [business, setBusiness] = useState<TenantBusinessSettings>(EMPTY_BUSINESS);
  const [businessSaving, setBusinessSaving] = useState(false);
  const [businessSaved, setBusinessSaved] = useState(false);
  const [businessError, setBusinessError] = useState<string | null>(null);
  const [businessFieldErrors, setBusinessFieldErrors] = useState<Record<string, string>>({});
  const [businessConflict, setBusinessConflict] = useState<string | null>(null);
  const [branding, setBranding] = useState<ResolvedBranding>(() => resolveBranding());
  const [brandingSaving, setBrandingSaving] = useState(false);
  const [brandingMessage, setBrandingMessage] = useState<string | null>(null);


  useEffect(() => {
    (async () => {
      try {
        const token = await getToken();
        const [genRes, wcRes, tenantRes, brandingRes, paypalRes, uberRes, pickupRes] = await Promise.all([
          fetch("/api/admin/settings", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/admin/settings/woocommerce", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/settings", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/branding", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/admin/settings/paypal-status", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/admin/settings/uber-direct", { headers: { Authorization: `Bearer ${token}` } }),
          fetch("/api/admin/settings/pickup-hours", { headers: { Authorization: `Bearer ${token}` } }),
        ]);
        let merged: Partial<AdminSettings> = {};
        if (genRes.ok) merged = { ...merged, ...(await genRes.json()) };
        if (tenantRes.ok) {
          const tenantSettings = await tenantRes.json();
          setBusiness({ ...EMPTY_BUSINESS, ...(tenantSettings.business ?? {}) });
        }
        if (brandingRes.ok) setBranding(resolveBranding(await brandingRes.json()));
        if (paypalRes.ok) {
          const status = await paypalRes.json() as PayPalStatus;
          setPayPalStatus(status);
          setPayPalEnabled(status.enabled);
          if (status.environment === "sandbox" || status.environment === "live") setPayPalEnvironment(status.environment);
        }
        if (uberRes.ok) setUber(await uberRes.json() as UberDirectSettings);
        if (pickupRes.ok) {
          const data = await pickupRes.json() as { locations: PickupAdminLocation[] };
          setPickupLocations(data.locations);
          const first = data.locations.find(location => location.isActive) ?? data.locations[0];
          if (first) { setPickupLocationId(first.id); setPickupDraft(first.schedule ?? emptyPickupSchedule()); }
        }
        if (wcRes.ok) {
          const wc = await wcRes.json();
          merged = {
            ...merged,
            wcStoreUrl: wc.wcStoreUrl ?? wc.wc_store_url ?? "",
            wcConsumerKeySet: !!(wc.wcConsumerKeySet ?? wc.hasConsumerKey),
            wcConsumerSecretSet: !!(wc.wcConsumerSecretSet ?? wc.hasConsumerSecret),
            wcWebhookSecretSet: !!(wc.wcWebhookSecretSet ?? wc.hasWebhookSecret),
            wcEnabled: wc.wcEnabled ?? wc.enabled ?? true,
          };
          setWcStoreUrl(merged.wcStoreUrl ?? "");
        }
        setSettings(s => ({
          ...s,
          ...merged,
        }));
      } catch { /* ignore fetch errors */ }
      setLoading(false);
    })();
  }, [getToken]);


  function setBusinessField<K extends keyof TenantBusinessSettings>(key: K, value: TenantBusinessSettings[K]) {
    setBusiness(current => ({ ...current, [key]: value }));
  }

  function setBusinessAddressField<K extends keyof BusinessAddress>(key: K, value: string) {
    setBusiness(current => ({
      ...current,
      businessAddress: { ...current.businessAddress, [key]: value || null },
    }));
  }

  async function reloadBusinessSettings() {
    const token = await getToken();
    const res = await fetch("/api/settings", { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) {
      const data = await res.json();
      setBusiness({ ...EMPTY_BUSINESS, ...(data.business ?? {}) });
    }
  }

  async function saveBusiness() {
    setBusinessSaving(true);
    setBusinessError(null);
    setBusinessConflict(null);
    setBusinessFieldErrors({});
    try {
      const token = await getToken();
      const res = await fetch("/api/settings/business", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          version: business.version,
          legalBusinessName: business.legalBusinessName || null,
          publicBusinessName: business.publicBusinessName || null,
          appName: business.appName || null,
          websiteUrl: business.websiteUrl || null,
          storefrontUrl: business.storefrontUrl || null,
          supportEmail: business.supportEmail || null,
          supportPhone: business.supportPhone || null,
          businessAddress: business.businessAddress,
          timezone: business.timezone,
          defaultCurrency: business.defaultCurrency,
          businessDescription: business.businessDescription || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        setBusinessConflict("These business settings were changed elsewhere. The latest version has been reloaded; review your changes before saving again.");
        await reloadBusinessSettings();
        return;
      }
      if (!res.ok) {
        setBusinessError(data.error ?? "Business settings save failed");
        setBusinessFieldErrors(data.fieldErrors ?? {});
        return;
      }
      setBusiness({ ...EMPTY_BUSINESS, ...(data.business ?? {}) });
      setBusinessSaved(true);
      setTimeout(() => setBusinessSaved(false), 2500);
    } catch (e) {
      setBusinessError((e as Error)?.message ?? "Network error");
    } finally {
      setBusinessSaving(false);
    }
  }

  async function saveBranding() {
    setBrandingSaving(true);
    setBrandingMessage(null);
    try {
      const token = await getToken();
      const customer = Object.fromEntries(Object.entries(branding.customer).filter(([key]) => key !== "domainVerificationState"));
      const res = await fetch("/api/settings/branding", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ customer, supplier: branding.supplier }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Branding save failed");
      setBranding(resolveBranding(data));
      setBrandingMessage("Branding saved");
    } catch (error) {
      setBrandingMessage(error instanceof Error ? error.message : "Branding save failed");
    } finally {
      setBrandingSaving(false);
    }
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/admin/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(settings),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error ?? "Save failed"); return; }
      if (["off", "sensitive", "all"].includes(data.screenPrivacyMode)) {
        setSettings(current => ({ ...current, screenPrivacyMode: data.screenPrivacyMode }));
        window.dispatchEvent(new CustomEvent("myorder:screen-privacy-policy", { detail: { mode: data.screenPrivacyMode } }));
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError((e as Error)?.message ?? "Network error");
    } finally {
      setSaving(false);
    }
  }

  async function saveWooCredentials() {
    if ((!settings.wcConsumerKeySet || !settings.wcConsumerSecretSet) && (!wcKey.trim() || !wcSecret.trim())) {
      setWcError("Both Consumer Key and Consumer Secret are required.");
      return;
    }
    if (Boolean(wcKey.trim()) !== Boolean(wcSecret.trim())) {
      setWcError("Enter both consumer credentials together, or leave both blank to keep the saved pair.");
      return;
    }
    if (!wcStoreUrl.trim()) {
      setWcError("Enter the WooCommerce Store URL.");
      return;
    }
    setWcSaving(true);
    setWcError(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/admin/settings/woocommerce", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ wcStoreUrl, ...(wcKey.trim() && wcSecret.trim() ? { wcConsumerKey: wcKey, wcConsumerSecret: wcSecret } : {}), ...(wcWebhookSecret.trim() ? { wcWebhookSecret } : {}), enabled: settings.wcEnabled }),
      });
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.includes("application/json")) {
        setWcError(`Server returned an unexpected response (HTTP ${res.status}). Make sure the API server is running.`);
        return;
      }
      const data = await res.json();
      if (!res.ok) { setWcError(data.error ?? "Save failed"); return; }
      setSettings(s => ({ ...s, wcStoreUrl: data.wcStoreUrl, wcConsumerKeySet: data.wcConsumerKeySet, wcConsumerSecretSet: data.wcConsumerSecretSet, wcWebhookSecretSet: data.wcWebhookSecretSet, wcEnabled: data.wcEnabled ?? s.wcEnabled }));
      setWcStoreUrl(data.wcStoreUrl ?? wcStoreUrl.trim());
      setWcKey("");
      setWcSecret("");
      setWcWebhookSecret("");
      setWcSaved(true);
      setTimeout(() => setWcSaved(false), 3000);
    } catch (e) {
      setWcError((e as Error)?.message ?? "Network error");
    } finally {
      setWcSaving(false);
    }
  }

  async function toggleWooEnabled(enabled: boolean) {
    setSettings(s => ({ ...s, wcEnabled: enabled }));
    try {
      const token = await getToken();
      await fetch("/api/admin/settings/woocommerce", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ enabled }),
      });
    } catch { /* ignore */ }
  }

  async function loadCatalogDiagnostics() {
    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/admin/settings/diagnostics/catalog", { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed to load catalog diagnostics");
      setDiagnostics(data);
    } catch (e) {
      setDiagnosticsError(e instanceof Error ? e.message : "Failed to load catalog diagnostics");
    } finally {
      setDiagnosticsLoading(false);
    }
  }

  async function testWooConnection() {
    setWcTesting(true);
    setWcTestResult(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/admin/woocommerce/test", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        setWcTestResult({ ok: true, message: `Connected${data.wcVersion ? ` — WooCommerce ${data.wcVersion}` : ""}` });
      } else {
        setWcTestResult({ ok: false, message: data.message ?? data.error ?? `HTTP ${res.status}` });
      }
    } catch (e) {
      setWcTestResult({ ok: false, message: (e as Error)?.message ?? "Network error" });
    } finally {
      setWcTesting(false);
    }
  }

  async function saveUber() {
    setUberSaving(true); setUberMessage(null);
    try {
      const token = await getToken();
      const res = await fetch("/api/admin/settings/uber-direct", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ enabled: uber.enabled, environment: uber.environment, customerId: uber.customerId?.trim() || undefined, clientId: uber.clientId?.trim() || undefined, clientSecret: uberClientSecret, webhookSigningKey: uberWebhookKey, pickupLocationId: uber.pickupLocationId, pickupLatitude: uber.pickupLatitude, pickupLongitude: uber.pickupLongitude, externalStoreId: uber.externalStoreId?.trim() || null, pickupWindowMinutes: uber.pickupWindowMinutes, dropoffWindowMinutes: uber.dropoffWindowMinutes, dispatchEnabled: uber.dispatchEnabled }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Uber Direct settings save failed");
      setUber(data as UberDirectSettings); setUberClientSecret(""); setUberWebhookKey(""); setUberMessage("Uber Direct settings saved");
    } catch (error) { setUberMessage(error instanceof Error ? error.message : "Uber Direct settings save failed"); }
    finally { setUberSaving(false); }
  }

  async function testUber(kind: "connection" | "quote") {
    setUberTesting(kind); setUberMessage(null);
    try {
      const token = await getToken();
      const res = await fetch(`/api/admin/settings/uber-direct/test-${kind}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: kind === "quote" ? JSON.stringify({ dropoffAddress: uberDestination }) : undefined });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? data.connection ?? "Uber Direct test failed");
      setUberMessage(kind === "connection" ? "OAuth connection verified" : `Test quote: ${data.amountCents} ${data.currency}; expires ${data.expires ?? "unknown"}. No courier was created.`);
    } catch (error) { setUberMessage(error instanceof Error ? error.message : "Uber Direct test failed"); }
    finally { setUberTesting(null); }
  }

  function selectPickupLocation(id: number) {
    const location = pickupLocations.find(candidate => candidate.id === id);
    setPickupLocationId(id);
    setPickupDraft(location?.schedule ?? emptyPickupSchedule(business.timezone));
    setPickupMessage(null);
  }

  function setPickupDay(dayOfWeek: number, enabled: boolean, field?: "open" | "close", value?: string) {
    setPickupDraft(current => {
      const existing = current.weeklyHours.find(day => day.dayOfWeek === dayOfWeek);
      let weeklyHours = current.weeklyHours.filter(day => day.dayOfWeek !== dayOfWeek);
      if (enabled) {
        const interval = existing?.intervals[0] ?? { open: "", close: "" };
        const clock = value ? normalizeClock(value) : "";
        weeklyHours = [...weeklyHours, { dayOfWeek, intervals: [{ ...interval, ...(field && clock ? { [field]: clock } : {}) }] }].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
      }
      return { ...current, weeklyHours };
    });
  }

  async function savePickupHours() {
    if (!pickupLocationId) return;
    const draft = normalizePickupSchedule(pickupDraft);
    const invalidDay = draft.weeklyHours.find(day => {
      const interval = day.intervals[0];
      return !interval || !interval.open || !interval.close || interval.open === interval.close;
    });
    if (invalidDay) {
      setPickupMessage("Set a different opening and closing time for every open day before saving.");
      return;
    }
    setPickupSaving(true); setPickupMessage(null);
    try {
      const token = await getToken();
      const response = await fetch(`/api/admin/settings/pickup-hours/${pickupLocationId}`, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(draft) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "Pickup hours could not be saved");
      const saved = data as PickupSchedule & { updatedAt: string };
      setPickupDraft(saved);
      setPickupLocations(locations => locations.map(location => location.id === pickupLocationId ? { ...location, schedule: saved } : location));
      setPickupMessage("Pickup hours saved");
    } catch (error) { setPickupMessage(error instanceof Error ? error.message : "Pickup hours could not be saved"); }
    finally { setPickupSaving(false); }
  }

  function set<K extends keyof AdminSettings>(key: K, value: AdminSettings[K]) {
    setSettings(s => ({ ...s, [key]: value }));
  }

  async function runCaptureDetectionTest() {
    setCaptureTestMessage(null);
    const support = getScreenCaptureDetector().getSnapshot().status;
    if (support === "unsupported") {
      setCaptureTestMessage(`This browser does not support MyOrder.fun display capture. ${screenCaptureDetectionLimitation}`);
      return;
    }
    if (settings.screenPrivacyMode === "off") {
      setCaptureTestMessage("Save Sensitive screens only or All supported application screens before running the capture test.");
      return;
    }
    try {
      await startMyOrderScreenCapture();
      setCaptureTestMessage("Browser capture started. The privacy lock should now be visible. Stop sharing with the browser control, then select Check Again.");
    } catch (error) {
      setCaptureTestMessage(error instanceof Error && /Permission|NotAllowed|denied/i.test(error.message)
        ? "Screen sharing was cancelled or denied. No capture signal was activated."
        : error instanceof Error ? error.message : "Screen capture could not be started.");
    }
  }

  function BusinessField({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
    return <label className="space-y-1 text-xs"><span className="font-semibold text-muted-foreground uppercase tracking-widest">{label}</span>{children}{error && <span className="block text-[11px] text-red-300">{error}</span>}</label>;
  }

  function SettingRow({ label, description, children }: { label: string; description?: string; children: React.ReactNode }) {
    return (
      <div className="flex items-center justify-between py-4 border-b border-border/30 last:border-0">
        <div className="flex-1 pr-8">
          <div className="text-sm font-medium">{label}</div>
          {description && <div className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{description}</div>}
        </div>
        <div className="shrink-0">{children}</div>
      </div>
    );
  }

  if (loading) return (
    <div className="flex items-center justify-center h-64 text-muted-foreground text-sm">Loading settings...</div>
  );

  return (
    <div className="max-w-3xl mx-auto space-y-6 p-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center">
            <Settings size={18} className="text-primary" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Admin Settings</h1>
            <p className="text-xs text-muted-foreground mt-0.5">Configure ordering, printing, and data retention</p>
          </div>
        </div>
        <Button onClick={save} disabled={saving} className="gap-2 rounded-xl">
          {saving ? <RefreshCw size={14} className="animate-spin" /> : saved ? <CheckCircle2 size={14} /> : <Save size={14} />}
          {saved ? "Saved!" : saving ? "Saving..." : "Save Changes"}
        </Button>
      </div>

      {error && (
        <div className="p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-red-400 text-sm">{error}</div>
      )}

      <Tabs defaultValue="business">
        <TabsList className="rounded-xl bg-muted/30 border border-border/40 mb-2 flex flex-wrap h-auto justify-start">
          <TabsTrigger value="business" className="rounded-lg text-xs">Business</TabsTrigger>
          <TabsTrigger value="branding" className="rounded-lg text-xs">Branding</TabsTrigger>
          <TabsTrigger value="products" className="rounded-lg text-xs">Products</TabsTrigger>
          <TabsTrigger value="checkout" className="rounded-lg text-xs">Checkout</TabsTrigger>
          <TabsTrigger value="pickup-hours" className="rounded-lg text-xs">Pickup Hours</TabsTrigger>
          <TabsTrigger value="uber" className="rounded-lg text-xs">Delivery · Uber Direct</TabsTrigger>
          <TabsTrigger value="printing" className="rounded-lg text-xs">Printing</TabsTrigger>
          <TabsTrigger value="purge" className="rounded-lg text-xs">Purge</TabsTrigger>
          <TabsTrigger value="woocommerce" className="rounded-lg text-xs">WooCommerce</TabsTrigger>
          <TabsTrigger value="ai" className="rounded-lg text-xs">AI Concierge</TabsTrigger>
          <TabsTrigger value="privacy" className="rounded-lg text-xs">Privacy</TabsTrigger>
          <TabsTrigger value="disclaimer" className="rounded-lg text-xs">Disclaimer</TabsTrigger>
          <TabsTrigger value="diagnostics" className="rounded-lg text-xs">Diagnostics</TabsTrigger>
        </TabsList>


        <TabsContent value="business">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Business Settings</div>
                <p className="text-xs text-muted-foreground mt-1">Tenant-scoped business identity. Runtime app-shell branding will be applied in a later branding phase.</p>
              </div>
              <div className="text-[11px] font-mono text-muted-foreground">Version {business.version}</div>
            </div>
            {businessError && <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">{businessError}</div>}
            {businessConflict && <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">{businessConflict}</div>}
            <div className="grid gap-3 md:grid-cols-2">
              <BusinessField label="Legal business name" error={businessFieldErrors.legalBusinessName}><Input value={business.legalBusinessName ?? ""} onChange={e => setBusinessField("legalBusinessName", e.target.value)} /></BusinessField>
              <BusinessField label="Public business name" error={businessFieldErrors.publicBusinessName}><Input value={business.publicBusinessName ?? ""} onChange={e => setBusinessField("publicBusinessName", e.target.value)} /></BusinessField>
              <BusinessField label="App display name" error={businessFieldErrors.appName}><Input value={business.appName ?? ""} onChange={e => setBusinessField("appName", e.target.value)} /></BusinessField>
              <BusinessField label="Support email" error={businessFieldErrors.supportEmail}><Input type="email" value={business.supportEmail ?? ""} onChange={e => setBusinessField("supportEmail", e.target.value)} /></BusinessField>
              <BusinessField label="Website URL" error={businessFieldErrors.websiteUrl}><Input value={business.websiteUrl ?? ""} onChange={e => setBusinessField("websiteUrl", e.target.value)} placeholder="https://example.com" /></BusinessField>
              <BusinessField label="Storefront URL" error={businessFieldErrors.storefrontUrl}><Input value={business.storefrontUrl ?? ""} onChange={e => setBusinessField("storefrontUrl", e.target.value)} placeholder="https://shop.example.com" /></BusinessField>
              <BusinessField label="Support phone" error={businessFieldErrors.supportPhone}><Input value={business.supportPhone ?? ""} onChange={e => setBusinessField("supportPhone", e.target.value)} /></BusinessField>
              <BusinessField label="Timezone" error={businessFieldErrors.timezone}><Input value={business.timezone} onChange={e => setBusinessField("timezone", e.target.value)} /></BusinessField>
              <BusinessField label="Currency" error={businessFieldErrors.defaultCurrency}><Select value={business.defaultCurrency} onValueChange={v => setBusinessField("defaultCurrency", v)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="USD">USD</SelectItem></SelectContent></Select></BusinessField>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <BusinessField label="Address line 1" error={businessFieldErrors["businessAddress.line1"]}><Input value={business.businessAddress.line1 ?? ""} onChange={e => setBusinessAddressField("line1", e.target.value)} /></BusinessField>
              <BusinessField label="Address line 2" error={businessFieldErrors["businessAddress.line2"]}><Input value={business.businessAddress.line2 ?? ""} onChange={e => setBusinessAddressField("line2", e.target.value)} /></BusinessField>
              <BusinessField label="City" error={businessFieldErrors["businessAddress.city"]}><Input value={business.businessAddress.city ?? ""} onChange={e => setBusinessAddressField("city", e.target.value)} /></BusinessField>
              <BusinessField label="Region" error={businessFieldErrors["businessAddress.region"]}><Input value={business.businessAddress.region ?? ""} onChange={e => setBusinessAddressField("region", e.target.value)} /></BusinessField>
              <BusinessField label="Postal code" error={businessFieldErrors["businessAddress.postalCode"]}><Input value={business.businessAddress.postalCode ?? ""} onChange={e => setBusinessAddressField("postalCode", e.target.value)} /></BusinessField>
              <BusinessField label="Country" error={businessFieldErrors["businessAddress.country"]}><Input value={business.businessAddress.country ?? ""} onChange={e => setBusinessAddressField("country", e.target.value.toUpperCase())} maxLength={2} /></BusinessField>
            </div>
            <BusinessField label="Business description" error={businessFieldErrors.businessDescription}><Textarea rows={4} value={business.businessDescription ?? ""} onChange={e => setBusinessField("businessDescription", e.target.value)} /></BusinessField>
            <Button onClick={() => void saveBusiness()} disabled={businessSaving} className="gap-2 rounded-xl">
              {businessSaving ? <RefreshCw size={14} className="animate-spin" /> : businessSaved ? <CheckCircle2 size={14} /> : <Save size={14} />}
              {businessSaved ? "Business saved" : businessSaving ? "Saving..." : "Save Business Settings"}
            </Button>
          </div>
        </TabsContent>

        <TabsContent value="branding">
          <div className="space-y-5">
            <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
              <div><div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Customer-facing tenant brand</div><p className="mt-1 text-xs text-muted-foreground">Blank fields fall back to MyOrder.fun. Domain verification state is server-controlled.</p></div>
              <div className="grid gap-3 md:grid-cols-2">
                <BusinessField label="Display name"><Input value={branding.customer.displayName} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, displayName: e.target.value } }))} /></BusinessField>
                <BusinessField label="Legal/business name"><Input value={branding.customer.legalName ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, legalName: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Logo path or HTTPS URL"><Input value={branding.customer.logoUrl} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, logoUrl: e.target.value } }))} /></BusinessField>
                <BusinessField label="Favicon path or HTTPS URL"><Input value={branding.customer.faviconUrl} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, faviconUrl: e.target.value } }))} /></BusinessField>
                <BusinessField label="Primary color"><Input value={branding.customer.primaryColor} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, primaryColor: e.target.value } }))} /></BusinessField>
                <BusinessField label="Secondary color"><Input value={branding.customer.secondaryColor} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, secondaryColor: e.target.value } }))} /></BusinessField>
                <BusinessField label="Support email"><Input value={branding.customer.supportEmail ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, supportEmail: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Support phone"><Input value={branding.customer.supportPhone ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, supportPhone: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Website"><Input value={branding.customer.websiteUrl ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, websiteUrl: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Checkout descriptor"><Input maxLength={22} value={branding.customer.checkoutDescriptor ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, checkoutDescriptor: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Custom domain"><Input value={branding.customer.customDomain ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, customDomain: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Verification state"><Input readOnly value={branding.customer.domainVerificationState} /></BusinessField>
              </div>
              <BusinessField label="Customer-facing terms/disclaimer"><Textarea rows={3} value={branding.customer.termsDisclaimer ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, termsDisclaimer: e.target.value || null } }))} /></BusinessField>
              <BusinessField label="Privacy/discretion notice"><Textarea rows={3} value={branding.customer.privacyNotice ?? ""} onChange={e => setBranding(v => ({ ...v, customer: { ...v.customer, privacyNotice: e.target.value || null } }))} /></BusinessField>
            </div>
            <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Supplier / fulfillment brand</div>
              <div className="grid gap-3 md:grid-cols-2">
                <BusinessField label="Display name"><Input value={branding.supplier.displayName ?? ""} onChange={e => setBranding(v => ({ ...v, supplier: { ...v.supplier, displayName: e.target.value || null } }))} /></BusinessField>
                <BusinessField label="Logo path or HTTPS URL"><Input value={branding.supplier.logoUrl ?? ""} onChange={e => setBranding(v => ({ ...v, supplier: { ...v.supplier, logoUrl: e.target.value || null } }))} /></BusinessField>
              </div>
              <BusinessField label="Attribution wording"><Textarea rows={2} value={branding.supplier.attribution ?? ""} onChange={e => setBranding(v => ({ ...v, supplier: { ...v.supplier, attribution: e.target.value || null } }))} /></BusinessField>
              <BusinessField label="Supplier disclaimer"><Textarea rows={3} value={branding.supplier.disclaimer ?? ""} onChange={e => setBranding(v => ({ ...v, supplier: { ...v.supplier, disclaimer: e.target.value || null } }))} /></BusinessField>
              <SettingRow label="Display supplier attribution" description="When disabled or empty, no wrapper or spacing is rendered."><Switch checked={branding.supplier.showAttribution} onCheckedChange={value => setBranding(v => ({ ...v, supplier: { ...v.supplier, showAttribution: value } }))} /></SettingRow>
            </div>
            {brandingMessage && <div className="text-xs text-muted-foreground">{brandingMessage}</div>}
            <Button onClick={() => void saveBranding()} disabled={brandingSaving} className="gap-2 rounded-xl"><Save size={14} />{brandingSaving ? "Saving..." : "Save Branding"}</Button>
          </div>
        </TabsContent>


        <TabsContent value="privacy">
          <div className="glass-card rounded-2xl p-5 border border-border/40">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-4">Privacy & Screenshot Deterrence</div>
            <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">Web/PWA apps cannot fully block screenshots. These controls add best-effort blur, print hiding, visible watermarks, and audit logging.</div>
            <div className="mb-5 rounded-xl border border-primary/30 bg-primary/5 p-4">
              <label className="block text-sm font-medium" htmlFor="screen-privacy-mode">Screen Privacy Protection</label>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">Conceals protected content only for browser display capture started through MyOrder.fun. Existing tenants default to Off.</p>
              <Select value={settings.screenPrivacyMode} onValueChange={value => set("screenPrivacyMode", value as ScreenPrivacyMode)}>
                <SelectTrigger id="screen-privacy-mode" className="mt-3 w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="sensitive">Sensitive screens only</SelectItem>
                  <SelectItem value="all">All supported application screens</SelectItem>
                </SelectContent>
              </Select>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">{screenCaptureDetectionLimitation}</p>
              <Button type="button" variant="outline" className="mt-4" onClick={() => void runCaptureDetectionTest()}>Run real browser capture test</Button>
              {captureTestMessage && <p className="mt-3 text-xs leading-5" role="status">{captureTestMessage}</p>}
            </div>
            <SettingRow label="Enable privacy mode" description="Apply tenant-scoped protection defaults to sensitive screens.">
              <Switch checked={settings.privacyModeEnabled} onCheckedChange={v => set("privacyModeEnabled", v)} />
            </SettingRow>
            <SettingRow label="Protect sensitive screens" description="Blur content when the app loses focus or enters the background.">
              <Switch checked={settings.sensitiveScreensProtectionEnabled} onCheckedChange={v => set("sensitiveScreensProtectionEnabled", v)} />
            </SettingRow>
            <SettingRow label="Show watermarks" description="Repeat the viewer email, role, company, and timestamp over sensitive content.">
              <Switch checked={settings.watermarkSensitiveScreens} onCheckedChange={v => set("watermarkSensitiveScreens", v)} />
            </SettingRow>
            <SettingRow label="Blur on background" description="Cover sensitive content on tab hidden, app background, blur, and PWA lifecycle events.">
              <Switch checked={settings.privacyBlurOnBackground} onCheckedChange={v => set("privacyBlurOnBackground", v)} />
            </SettingRow>
            <SettingRow label="Block print shortcut" description="Prevent Ctrl/Cmd+P where browsers allow and log attempts.">
              <Switch checked={settings.privacyPrintBlockingEnabled} onCheckedChange={v => set("privacyPrintBlockingEnabled", v)} />
            </SettingRow>
            <div className="pt-4">
              <div className="mb-2 text-xs font-semibold text-muted-foreground uppercase tracking-widest">Apply to roles</div>
              <div className="flex flex-wrap gap-2">
                {["user", "csr", "supervisor", "admin", "global_admin"].map(role => {
                  const active = settings.privacyProtectedRoles.includes(role);
                  return <button key={role} type="button" onClick={() => set("privacyProtectedRoles", active ? settings.privacyProtectedRoles.filter(r => r !== role) : [...settings.privacyProtectedRoles, role])} className={`px-3 py-1.5 text-xs font-semibold rounded-lg border ${active ? "bg-primary/15 border-primary/40 text-primary" : "bg-muted/20 border-border/40 text-muted-foreground"}`}>{role}</button>;
                })}
              </div>
            </div>
          </div>
        </TabsContent>


        <TabsContent value="disclaimer">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
            <div>
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Customer first-login disclaimer</div>
              <p className="text-xs text-muted-foreground mt-2">Editing this tenant-scoped copy increments the disclaimer version and requires customers to accept the current version before using the app.</p>
            </div>
            <div className="text-xs font-mono text-muted-foreground">Current version: {settings.customerDisclaimerVersion}</div>
            <Textarea
              value={settings.customerDisclaimerText}
              onChange={(e) => setSettings(current => ({ ...current, customerDisclaimerText: e.target.value }))}
              maxLength={5000}
              rows={8}
              className="font-mono text-sm"
            />
            <Button onClick={async () => {
              setSaving(true); setError(null);
              try {
                const token = await getToken();
                const res = await fetch("/api/admin/settings/customer-disclaimer", {
                  method: "PUT",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                  body: JSON.stringify({ text: settings.customerDisclaimerText }),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error || "Failed to save disclaimer");
                setSettings(current => ({ ...current, customerDisclaimerText: data.text, customerDisclaimerVersion: data.version }));
                setSaved(true);
                setTimeout(() => setSaved(false), 2000);
              } catch (err) {
                setError(err instanceof Error ? err.message : "Failed to save disclaimer");
              } finally {
                setSaving(false);
              }
            }} disabled={saving}>
              <Save className="h-4 w-4 mr-2" /> Save disclaimer
            </Button>
          </div>
        </TabsContent>



        <TabsContent value="diagnostics">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest flex items-center gap-2"><Bug size={13} /> Catalog Diagnostics</div>
                <p className="text-xs text-muted-foreground mt-2">Diagnostics moved here from the removed Catalog Debug page. Safe checkout fields are inspected on the same Product Master row and must not appear as separate inventory products.</p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => void loadCatalogDiagnostics()} disabled={diagnosticsLoading} className="gap-2 rounded-xl">
                <RefreshCw size={13} className={diagnosticsLoading ? "animate-spin" : ""} /> Load
              </Button>
            </div>
            {diagnosticsError && <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">{diagnosticsError}</div>}
            {diagnostics?.summary && (
              <div className="grid gap-2 md:grid-cols-3">
                {Object.entries(diagnostics.summary).slice(0, 9).map(([key, value]) => (
                  <div key={key} className="rounded-xl border border-border/30 bg-muted/10 p-3">
                    <div className="text-[10px] uppercase tracking-widest text-muted-foreground">{key}</div>
                    <div className="mt-1 text-sm font-semibold">{typeof value === "object" ? JSON.stringify(value) : String(value)}</div>
                  </div>
                ))}
              </div>
            )}
            {diagnostics?.items && (
              <div className="max-h-96 overflow-auto rounded-xl border border-border/30">
                <table className="w-full text-xs">
                  <thead className="bg-muted/20 text-muted-foreground">
                    <tr><th className="p-2 text-left">ID</th><th className="p-2 text-left">Product</th><th className="p-2 text-left">Safe Name</th><th className="p-2 text-left">Issues</th></tr>
                  </thead>
                  <tbody>
                    {diagnostics.items.slice(0, 100).map(item => (
                      <tr key={item.id} className="border-t border-border/20">
                        <td className="p-2 font-mono">{item.id}</td>
                        <td className="p-2">{item.alavontName || item.name}</td>
                        <td className="p-2 text-muted-foreground">{item.luciferCruzName || "—"}</td>
                        <td className="p-2 text-muted-foreground">{[...(item.missingFields ?? []), ...(item.filteredBecause ?? [])].join(", ") || "OK"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </TabsContent>

        {/* Products */}
        <TabsContent value="products">
          <div className="glass-card rounded-2xl p-5 border border-border/40">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-4">Product Settings</div>

            <SettingRow label="Enable Menu Import" description="Allow admins to import products via CSV upload.">
              <Switch checked={settings.menuImportEnabled} onCheckedChange={v => set("menuImportEnabled", v)} />
            </SettingRow>

            <SettingRow label="Show Out-of-Stock Items" description="Display products with alavont_in_stock = false in the customer catalog.">
              <Switch checked={settings.showOutOfStock} onCheckedChange={v => set("showOutOfStock", v)} />
            </SettingRow>

            <div className="pt-4 mt-4 border-t border-border/40 space-y-3">
              <div>
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Alavont Catalog Banners</div>
                <p className="text-xs text-muted-foreground mt-1">These images rotate at the top of the Alavont catalog.</p>
              </div>
              {(settings.catalogBannerImages ?? []).slice(0, 6).map((url, index) => (
                <div key={index} className="space-y-2">
                  {url.startsWith("data:image/") && (
                    <img src={url} alt={`Catalog banner ${index + 1} preview`} className="h-20 w-full rounded-lg object-cover" />
                  )}
                  <Input
                    value={url.startsWith("data:image/") ? "Uploaded image (saved with settings)" : url}
                    readOnly={url.startsWith("data:image/")}
                    onChange={(e) => {
                      const next = [...settings.catalogBannerImages];
                      next[index] = e.target.value;
                      set("catalogBannerImages", next);
                    }}
                    className="rounded-xl h-9 text-sm bg-background/50"
                    placeholder="/banners/banner1.png or image URL"
                    aria-label={`Catalog banner ${index + 1} image URL`}
                  />
                  <label className="inline-flex cursor-pointer items-center rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted/50">
                    {bannerUploadIndex === index ? "Preparing image…" : `Upload banner ${index + 1}`}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="sr-only"
                      disabled={bannerUploadIndex !== null}
                      onChange={async (event) => {
                        const input = event.currentTarget;
                        const file = input.files?.[0];
                        if (!file) return;
                        setBannerUploadError(null);
                        setBannerUploadIndex(index);
                        try {
                          const dataUrl = await compressBannerImage(file);
                          const next = [...settings.catalogBannerImages];
                          next[index] = dataUrl;
                          set("catalogBannerImages", next);
                        } catch (uploadError) {
                          setBannerUploadError(uploadError instanceof Error ? uploadError.message : "Image upload failed.");
                        } finally {
                          setBannerUploadIndex(null);
                          input.value = "";
                        }
                      }}
                    />
                  </label>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">Uploads are resized and saved with the settings. Click Save Settings to publish the changes.</p>
              {bannerUploadError && <p role="alert" className="text-sm text-destructive">{bannerUploadError}</p>}
            </div>
          </div>
        </TabsContent>

        {/* Checkout */}
        <TabsContent value="checkout">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-1">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-4">Checkout Settings</div>

            <SettingRow label="Checkout Conversion Preview" description="Show customers a brief summary before payment that the cart has been converted to merchant naming. Does not reveal internal naming.">
              <Switch checked={settings.checkoutConversionPreview} onCheckedChange={v => set("checkoutConversionPreview", v)} />
            </SettingRow>

            <SettingRow label="Use Merchant Images" description="Send Lucifer Cruz image URLs to the payment processor instead of Alavont image URLs.">
              <Switch checked={settings.merchantImageEnabled} onCheckedChange={v => set("merchantImageEnabled", v)} />
            </SettingRow>

            <SettingRow label="Enabled Payment Processors" description="Active payment methods available at checkout.">
              <div className="flex flex-wrap gap-2">
                {PAYMENT_PROCESSORS.map(({ id, label }) => {
                  const active = settings.enabledProcessors.includes(id);
                  return (
                    <button
                      key={id}
                      onClick={() => set("enabledProcessors", active
                        ? settings.enabledProcessors.filter(x => x !== id)
                        : [...settings.enabledProcessors, id]
                      )}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-all ${active ? "bg-primary/15 border-primary/40 text-primary" : "bg-muted/20 border-border/40 text-muted-foreground"}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </SettingRow>

            <div className="mt-5 pt-5 border-t border-border/40 space-y-3">
              <div>
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Cash</div>
                <p className="text-xs text-muted-foreground mt-1">Cash is an internal tender. It has no merchant ID, API key, checkout handle, or webhook.</p>
              </div>
              <div className="rounded-xl border border-border/30 bg-muted/10 p-3 text-xs text-muted-foreground space-y-1">
                <p><strong className="text-foreground">Enabled:</strong> {settings.enabledProcessors.includes("cash") ? "Yes" : "No"}</p>
                <p>Cash acceptance requires the employee to be authorized and assigned to the active accountable cash session/shift. Closeout is reconciled through General Queue or the assigned CSR shift.</p>
              </div>

              <div className="pt-3">
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">PayPal</div>
                <p className="text-xs text-muted-foreground mt-1">PayPal credentials are encrypted for this tenant. Saved values are never displayed; leave a field blank to retain it.</p>
              </div>
              <div className="rounded-xl border border-border/30 bg-muted/10 p-3 text-xs space-y-2">
                <div className="grid gap-1 sm:grid-cols-2">
                  <p><strong>Enabled:</strong> {paypalStatus?.enabled ? "Yes" : "No"}</p>
                  <p><strong>Environment:</strong> {paypalStatus?.environment ?? "Not tested"}</p>
                  <p><strong>Client ID:</strong> {paypalStatus?.clientIdConfigured ? "Configured" : "Not configured"}</p>
                  <p><strong>Client Secret:</strong> {paypalStatus?.clientSecretConfigured ? "Configured" : "Not configured"}</p>
                  <p><strong>Webhook ID:</strong> {paypalStatus?.webhookIdConfigured ? "Configured" : "Not configured"}</p>
                  <p><strong>Connection:</strong> {paypalStatus?.connection === "not_tested" ? "Not tested" : paypalStatus?.connection ?? "Not tested"}</p>
                </div>
                <p><strong>Webhook URL:</strong> <code>{typeof window === "undefined" ? "/api/webhooks/paypal" : `${window.location.origin}/api/webhooks/paypal`}</code></p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="text-xs">Environment
                    <select className="mt-1 w-full rounded border border-border bg-background p-2" value={paypalEnvironment} onChange={event => setPayPalEnvironment(event.target.value as "sandbox" | "live")}>
                      <option value="sandbox">Sandbox</option><option value="live">Live</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={paypalEnabled} onChange={event => setPayPalEnabled(event.target.checked)} /> Enable PayPal</label>
                  <label className="text-xs">Client ID (blank retains saved value)<Input className="mt-1" value={paypalClientId} onChange={event => setPayPalClientId(event.target.value)} autoComplete="off" /></label>
                  <label className="text-xs">Client Secret (blank retains saved value)<Input className="mt-1" type="password" value={paypalClientSecret} onChange={event => setPayPalClientSecret(event.target.value)} autoComplete="new-password" /></label>
                  <label className="text-xs">Webhook ID (blank retains saved value)<Input className="mt-1" value={paypalWebhookId} onChange={event => setPayPalWebhookId(event.target.value)} autoComplete="off" /></label>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={paypalSaving} onClick={async () => {
                  setPayPalSaving(true); setPayPalMessage(null);
                  try {
                    const token = await getToken();
                    const body = { enabled: paypalEnabled, environment: paypalEnvironment, ...(paypalClientId.trim() ? { clientId: paypalClientId.trim() } : {}), ...(paypalClientSecret.trim() ? { clientSecret: paypalClientSecret.trim() } : {}), ...(paypalWebhookId.trim() ? { webhookId: paypalWebhookId.trim() } : {}) };
                    const response = await fetch("/api/admin/settings/paypal-status", { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
                    const result = await response.json() as PayPalStatus & { error?: string };
                    if (!response.ok) throw new Error(result.error ?? "PayPal settings save failed");
                    setPayPalStatus(result); setPayPalClientId(""); setPayPalClientSecret(""); setPayPalWebhookId(""); setPayPalMessage("PayPal settings saved for this tenant.");
                  } catch (error) { setPayPalMessage(error instanceof Error ? error.message : "PayPal settings save failed"); }
                  finally { setPayPalSaving(false); }
                }}>{paypalSaving ? "Saving…" : "Save PayPal Settings"}</Button>
                {paypalMessage && <p role="status">{paypalMessage}</p>}
                <p><strong>PayPal Wallet:</strong> determined by the official PayPal SDK for the current merchant, buyer, and session.</p>
                <p><strong>Checkout:</strong> customers choose cash or pay digitally. Digital checkout shows Venmo, debit, credit, Apple Pay, and Google Pay. PayPal decides which of those can take a payment in the buyer's browser. Cash App is not a PayPal payment method. Card numbers stay inside PayPal's form. <strong>Vault/Saved Payments:</strong> {paypalStatus?.vault === "unknown" ? "not configured/verified" : paypalStatus?.vault ?? "not configured/verified"}.</p>
                <Button type="button" variant="outline" size="sm" disabled={paypalTesting} onClick={async () => {
                  setPayPalTesting(true);
                  try {
                    const token = await getToken();
                    const response = await fetch("/api/admin/settings/paypal-status/test", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
                    const result = await response.json() as { connection?: string };
                    setPayPalStatus(current => current ? { ...current, connection: response.ok ? "connected" : result.connection ?? "failed" } : current);
                  } catch { setPayPalStatus(current => current ? { ...current, connection: "failed" } : current); }
                  finally { setPayPalTesting(false); }
                }}>{paypalTesting ? "Testing…" : "Test Connection"}</Button>
              </div>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="pickup-hours">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-5">
            <div><h2 className="font-semibold">Location pickup hours</h2><p className="text-xs text-muted-foreground mt-1">Customers can place a pickup order immediately only while the store is open. Outside these hours they must choose a later pickup time, or they cannot place the order. A closing time at or before the opening time continues into the next day, such as 2:00 PM–2:00 AM.</p></div>
            {pickupLocations.length ? <>
              <label className="space-y-1 text-xs block"><span className="font-semibold text-muted-foreground uppercase tracking-widest">Storefront location</span><select className="w-full rounded-xl border border-border bg-background p-2" value={pickupLocationId ?? ""} onChange={event => selectPickupLocation(Number(event.target.value))}>{pickupLocations.map(location => <option key={location.id} value={location.id} disabled={!location.isActive}>{location.name}{location.isActive ? "" : " (inactive)"}</option>)}</select></label>
              <div className="grid sm:grid-cols-3 gap-3">
                <label className="space-y-1 text-xs"><span>Time zone</span><Input value={pickupDraft.timeZone} onChange={event => setPickupDraft(current => ({ ...current, timeZone: event.target.value }))} placeholder="America/Los_Angeles" /></label>
                <label className="space-y-1 text-xs"><span>Pickup slot length</span><select className="w-full h-9 rounded-xl border border-border bg-background px-2" value={pickupDraft.slotMinutes} onChange={event => setPickupDraft(current => ({ ...current, slotMinutes: Number(event.target.value) as PickupSchedule["slotMinutes"] }))}>{[10, 15, 20, 30, 45, 60].map(value => <option key={value} value={value}>{value} minutes</option>)}</select></label>
                <label className="space-y-1 text-xs"><span>Schedule up to</span><Input type="number" min={1} max={90} value={pickupDraft.maxAdvanceDays} onChange={event => setPickupDraft(current => ({ ...current, maxAdvanceDays: Number(event.target.value) }))} /></label>
              </div>
              <div className="space-y-2">
                <div className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Regular weekly hours</div>
                <div className="hidden sm:grid grid-cols-[7rem_1fr_1fr_1.4fr] gap-2 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground"><span>Day</span><span>Opens</span><span>Closes</span><span>Customers will see</span></div>
                {WEEKDAY_NAMES.map((day, dayOfWeek) => { const row = pickupDraft.weeklyHours.find(value => value.dayOfWeek === dayOfWeek); const open = row?.intervals[0]?.open ?? ""; const close = row?.intervals[0]?.close ?? ""; return <div key={day} className="grid grid-cols-1 sm:grid-cols-[7rem_1fr_1fr_1.4fr] gap-2 items-center border-b border-border/30 pb-2"><label className="flex items-center gap-2 text-sm"><Switch checked={!!row} onCheckedChange={enabled => setPickupDay(dayOfWeek, enabled)} />{day}</label><Input type="time" step={60} disabled={!row} value={open} onChange={event => setPickupDay(dayOfWeek, true, "open", event.target.value)} aria-label={`${day} opens`} /><Input type="time" step={60} disabled={!row} value={close} onChange={event => setPickupDay(dayOfWeek, true, "close", event.target.value)} aria-label={`${day} closes`} /><span className="text-xs">{row ? describePickupInterval(open, close) : "Closed"}</span></div>; })}
              </div>
              <div className="rounded-xl border border-border/40 bg-muted/20 p-3 text-xs space-y-1" data-testid="pickup-hours-preview">
                <div className="font-semibold">Hours that will be saved</div>
                {WEEKDAY_NAMES.map((day, dayOfWeek) => { const row = pickupDraft.weeklyHours.find(value => value.dayOfWeek === dayOfWeek); const interval = row?.intervals[0]; return <div key={day}>{day}: {interval ? describePickupInterval(interval.open, interval.close) : "Closed"}</div>; })}
              </div>
              <div className="space-y-3"><div className="flex justify-between items-center"><div><div className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Temporary closures and holiday hours</div><p className="text-[11px] text-muted-foreground">Date-specific entries replace regular hours for that date.</p></div><Button type="button" variant="outline" size="sm" onClick={() => setPickupDraft(current => ({ ...current, exceptions: [...current.exceptions, { date: new Date().toISOString().slice(0, 10), closed: true, label: "" }] }))}>Add date</Button></div>{pickupDraft.exceptions.map((exception, index) => <div key={`${exception.date}-${index}`} className="grid sm:grid-cols-[1fr_auto_1fr_1fr_1fr_auto] gap-2 items-center"><Input type="date" value={exception.date} onChange={event => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.map((row, rowIndex) => rowIndex === index ? { ...row, date: event.target.value } : row) }))} /><label className="flex items-center gap-1 text-xs"><Switch checked={exception.closed} onCheckedChange={closed => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.map((row, rowIndex) => rowIndex === index ? { ...row, closed, intervals: closed ? undefined : row.intervals?.length ? row.intervals : [{ open: "09:00", close: "17:00" }] } : row) }))} />Closed</label><Input type="time" disabled={exception.closed} value={exception.intervals?.[0]?.open ?? "09:00"} onChange={event => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.map((row, rowIndex) => rowIndex === index ? { ...row, intervals: [{ open: event.target.value, close: row.intervals?.[0]?.close ?? "17:00" }] } : row) }))} /><Input type="time" disabled={exception.closed} value={exception.intervals?.[0]?.close ?? "17:00"} onChange={event => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.map((row, rowIndex) => rowIndex === index ? { ...row, intervals: [{ open: row.intervals?.[0]?.open ?? "09:00", close: event.target.value }] } : row) }))} /><Input placeholder="Holiday label" value={exception.label ?? ""} onChange={event => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.map((row, rowIndex) => rowIndex === index ? { ...row, label: event.target.value } : row) }))} /><Button type="button" variant="ghost" size="sm" onClick={() => setPickupDraft(current => ({ ...current, exceptions: current.exceptions.filter((_, rowIndex) => rowIndex !== index) }))}>Remove</Button></div>)}</div>
              {pickupMessage && <p className="text-xs text-muted-foreground">{pickupMessage}</p>}
              <Button onClick={savePickupHours} disabled={pickupSaving || !pickupLocationId} className="gap-2">{pickupSaving ? <RefreshCw size={14} className="animate-spin" /> : <Save size={14} />}{pickupSaving ? "Saving…" : "Save pickup hours"}</Button>
            </> : <p className="text-sm text-muted-foreground">Create an active Storefront inventory location before configuring pickup hours.</p>}
          </div>
        </TabsContent>

        <TabsContent value="uber">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
            <div><div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Uber Direct</div><p className="mt-1 text-xs text-muted-foreground">Tenant-scoped credentials are encrypted and write-only. Dispatch remains separately controlled.</p></div>
            {uberMessage && <div className="rounded-xl border border-border/40 bg-muted/20 p-3 text-xs">{uberMessage}</div>}
            <div className={`rounded-xl border p-3 text-xs ${uber.quoteConfigurationComplete ? "border-emerald-500/30 bg-emerald-500/10" : "border-amber-500/30 bg-amber-500/10"}`}>{uber.quoteConfigurationComplete ? "Quote configuration is complete." : "Quotes remain blocked until pickup coordinates, time windows, external store ID, location, store hours, and contacts are configured."}</div>
            <SettingRow label="Enabled" description="Allows this tenant to request quotes after configuration is complete."><Switch checked={uber.enabled} onCheckedChange={value => setUber(current => ({ ...current, enabled: value }))} /></SettingRow>
            <SettingRow label="Dispatch enabled" description="When off, payment can never create a courier. Keep this off for staging acceptance."><Switch checked={uber.dispatchEnabled} onCheckedChange={value => setUber(current => ({ ...current, dispatchEnabled: value }))} /></SettingRow>
            <div className="grid gap-3 md:grid-cols-2">
              <BusinessField label="Environment"><Select value={uber.environment} onValueChange={value => setUber(current => ({ ...current, environment: value as "sandbox" | "production" }))}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="sandbox">Sandbox</SelectItem><SelectItem value="production">Production</SelectItem></SelectContent></Select></BusinessField>
              <BusinessField label="Pickup location"><Select value={uber.pickupLocationId ? String(uber.pickupLocationId) : "none"} onValueChange={value => setUber(current => ({ ...current, pickupLocationId: value === "none" ? null : Number(value) }))}><SelectTrigger><SelectValue placeholder="Select Storefront" /></SelectTrigger><SelectContent><SelectItem value="none">Select Storefront</SelectItem>{uber.pickupLocations.filter(location => location.eligible).map(location => <SelectItem key={location.id} value={String(location.id)}>{location.name}</SelectItem>)}</SelectContent></Select></BusinessField>
              <BusinessField label="Pickup latitude"><Input type="number" step="0.000001" min={-90} max={90} value={uber.pickupLatitude ?? ""} onChange={event => setUber(current => ({ ...current, pickupLatitude: event.target.value === "" ? null : Number(event.target.value) }))} placeholder="Saved store coordinate" /></BusinessField>
              <BusinessField label="Pickup longitude"><Input type="number" step="0.000001" min={-180} max={180} value={uber.pickupLongitude ?? ""} onChange={event => setUber(current => ({ ...current, pickupLongitude: event.target.value === "" ? null : Number(event.target.value) }))} placeholder="Saved store coordinate" /></BusinessField>
              <BusinessField label="Uber external store ID"><Input value={uber.externalStoreId ?? ""} onChange={event => setUber(current => ({ ...current, externalStoreId: event.target.value }))} placeholder="Approved Uber store identifier" /></BusinessField>
              <BusinessField label="Pickup window (minutes)"><Input type="number" min={5} max={240} value={uber.pickupWindowMinutes ?? ""} onChange={event => setUber(current => ({ ...current, pickupWindowMinutes: event.target.value === "" ? null : Number(event.target.value) }))} /></BusinessField>
              <BusinessField label="Delivery window after pickup (minutes)"><Input type="number" min={15} max={480} value={uber.dropoffWindowMinutes ?? ""} onChange={event => setUber(current => ({ ...current, dropoffWindowMinutes: event.target.value === "" ? null : Number(event.target.value) }))} /></BusinessField>
              <BusinessField label="Customer ID"><Input value={uber.customerId ?? ""} onChange={event => setUber(current => ({ ...current, customerId: event.target.value }))} /></BusinessField>
              <BusinessField label="Client ID"><Input value={uber.clientId ?? ""} onChange={event => setUber(current => ({ ...current, clientId: event.target.value }))} /></BusinessField>
              <BusinessField label={`Client Secret ${uber.clientSecret.configured ? "(saved; blank preserves)" : ""}`}><Input type="password" value={uberClientSecret} onChange={event => setUberClientSecret(event.target.value)} placeholder={uber.clientSecret.configured ? "Leave blank to preserve" : "Required"} /></BusinessField>
              <BusinessField label={`Webhook Signing Key ${uber.webhookSigningKey.configured ? "(saved; blank preserves)" : ""}`}><Input type="password" value={uberWebhookKey} onChange={event => setUberWebhookKey(event.target.value)} placeholder={uber.webhookSigningKey.configured ? "Leave blank to preserve" : "Optional until provided"} /></BusinessField>
            </div>
            <Button type="button" onClick={() => void saveUber()} disabled={uberSaving}>{uberSaving ? "Saving…" : "Save Uber Direct settings"}</Button>
            <div className="border-t border-border/30 pt-4 space-y-3"><div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Safe acceptance tests</div><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" onClick={() => void testUber("connection")} disabled={uberTesting !== null}>{uberTesting === "connection" ? "Testing…" : "Test Connection"}</Button><Input className="max-w-md" value={uberDestination} onChange={event => setUberDestination(event.target.value)} placeholder="Complete test destination address" /><Button type="button" variant="outline" onClick={() => void testUber("quote")} disabled={uberTesting !== null || !uberDestination.trim()}>{uberTesting === "quote" ? "Quoting…" : "Test Delivery Quote"}</Button></div><p className="text-xs text-muted-foreground">The quote test never creates a delivery.</p></div>
          </div>
        </TabsContent>

        {/* Printing */}
        <TabsContent value="printing">
          <div className="glass-card rounded-2xl p-5 border border-border/40">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-4">Printing Settings</div>

            <SettingRow label="Auto-Print on Payment Success" description="Automatically trigger receipt and label printing when a payment is confirmed.">
              <Switch checked={settings.autoPrintOnPayment} onCheckedChange={v => set("autoPrintOnPayment", v)} />
            </SettingRow>

            <SettingRow label="Receipt Template Style">
              <Select value={settings.receiptTemplateStyle} onValueChange={v => set("receiptTemplateStyle", v)}>
                <SelectTrigger className="w-36 h-8 text-xs rounded-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="standard">Standard</SelectItem>
                  <SelectItem value="compact">Compact</SelectItem>
                  <SelectItem value="detailed">Detailed</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow label="Label Template Style">
              <Select value={settings.labelTemplateStyle} onValueChange={v => set("labelTemplateStyle", v)}>
                <SelectTrigger className="w-36 h-8 text-xs rounded-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="standard">Standard</SelectItem>
                  <SelectItem value="minimal">Minimal</SelectItem>
                  <SelectItem value="full">Full Detail</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow label="Receipt Line Item Name Mode" description="Controls which product name appears on customer receipts. 'Both' prints Alavont name + LC secondary line.">
              <Select value={settings.receiptLineNameMode} onValueChange={v => set("receiptLineNameMode", v)}>
                <SelectTrigger className="w-40 h-8 text-xs rounded-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="alavont_only">Alavont Only</SelectItem>
                  <SelectItem value="lucifer_only">Lucifer Cruz Only</SelectItem>
                  <SelectItem value="both">Both (Dual Line)</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>
          </div>
        </TabsContent>

        {/* Purge */}
        <TabsContent value="purge">
          <div className="space-y-4">
            <div className="glass-card rounded-2xl p-5 border border-border/40">
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-4">Data Purge Settings</div>

              <div className="text-xs text-muted-foreground bg-muted/20 rounded-xl p-3 mb-4 leading-relaxed border border-border/30">
                Note: Even when orders are deleted from this app, payment processors retain their own records independently. Purging here only affects this platform's database.
              </div>

              <SettingRow label="Purge Mode" description="How completed order data is removed after fulfillment.">
                <Select value={settings.purgeMode} onValueChange={v => set("purgeMode", v)}>
                  <SelectTrigger className="w-40 h-8 text-xs rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="immediate">Immediate Hard Delete</SelectItem>
                    <SelectItem value="delayed">Delayed Delete</SelectItem>
                    <SelectItem value="partial">Partial Purge (PII only)</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>

              {settings.purgeMode === "delayed" && (
                <SettingRow label="Purge Delay (hours)" description="How many hours after completion before the order is automatically purged.">
                  <Input
                    type="number"
                    min={1}
                    max={8760}
                    value={settings.purgeDelayHours}
                    onChange={e => set("purgeDelayHours", parseInt(e.target.value) || 72)}
                    className="w-24 h-8 text-xs rounded-lg"
                  />
                </SettingRow>
              )}

              <SettingRow label="Keep Audit Token" description="After purge, retain an anonymous reference token for compliance and payment reconciliation.">
                <Switch checked={settings.keepAuditToken} onCheckedChange={v => set("keepAuditToken", v)} />
              </SettingRow>

              <SettingRow label="Keep Failed Payment Logs" description="Retain records of failed or declined payment attempts even after the order is purged.">
                <Switch checked={settings.keepFailedPaymentLogs} onCheckedChange={v => set("keepFailedPaymentLogs", v)} />
              </SettingRow>
            </div>

            {/* Mode descriptions */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {[
                { mode: "immediate", title: "Immediate Hard Delete", desc: "Deletes order, items, customer details, queue details, and notes immediately on fulfillment." },
                { mode: "delayed", title: "Delayed Delete", desc: "Marks order complete, keeps encrypted for the configured delay period, then auto-deletes via background job." },
                { mode: "partial", title: "Partial Purge", desc: "Removes customer-identifying data and notes. Keeps minimal payment reference, timestamp, amount, and audit token." },
              ].map(({ mode, title, desc }) => (
                <div
                  key={mode}
                  className={`p-4 rounded-xl border text-xs leading-relaxed cursor-pointer transition-all ${settings.purgeMode === mode ? "border-primary/40 bg-primary/[0.06]" : "border-border/30"}`}
                  onClick={() => set("purgeMode", mode)}
                >
                  <div className={`font-semibold mb-1 ${settings.purgeMode === mode ? "text-primary" : ""}`}>{title}</div>
                  <div className="text-muted-foreground">{desc}</div>
                </div>
              ))}
            </div>
          </div>
        </TabsContent>

        {/* WooCommerce */}
        <TabsContent value="woocommerce">
          <div className="space-y-4">
            {/* Current status */}
            <div className="glass-card rounded-2xl p-5 border border-border/40">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-8 h-8 rounded-xl flex items-center justify-center"
                  style={{ background: "linear-gradient(135deg, #DC143C, #8B0000)" }}>
                  <ShoppingBag size={14} className="text-white" />
                </div>
                <div>
                  <div className="text-sm font-semibold">WooCommerce Integration</div>
                  <div className="text-xs text-muted-foreground">Credentials are saved to the database and used automatically for all syncs</div>
                </div>
              </div>

              {/* Status badges */}
              <div className="flex flex-wrap gap-2 mb-5">
                <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium ${settings.wcConsumerKeySet ? "bg-green-500/10 text-green-400 border border-green-500/30" : "bg-muted/20 text-muted-foreground border border-border/40"}`}>
                  <div className={`w-1.5 h-1.5 rounded-full ${settings.wcConsumerKeySet ? "bg-green-400" : "bg-muted-foreground"}`} />
                  Consumer Key: {settings.wcConsumerKeySet ? "Saved" : "Not set"}
                </div>
                <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium ${settings.wcConsumerSecretSet ? "bg-green-500/10 text-green-400 border border-green-500/30" : "bg-muted/20 text-muted-foreground border border-border/40"}`}>
                  <div className={`w-1.5 h-1.5 rounded-full ${settings.wcConsumerSecretSet ? "bg-green-400" : "bg-muted-foreground"}`} />
                  Consumer Secret: {settings.wcConsumerSecretSet ? "Saved" : "Not set"}
                </div>
                {settings.wcConsumerKeySet && settings.wcConsumerSecretSet && (
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-green-500/10 text-green-400 border border-green-500/30">
                    <div className="w-1.5 h-1.5 rounded-full bg-green-400" />
                    Store: {settings.wcStoreUrl}
                  </div>
                )}
              </div>

              {/* Credential form */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">
                  {settings.wcConsumerKeySet && settings.wcConsumerSecretSet ? "Update Credentials" : "Set Credentials"}
                </div>

                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">Store URL</label>
                  <Input
                    value={wcStoreUrl}
                    onChange={e => setWcStoreUrl(e.target.value)}
                    placeholder="https://your-store.example"
                    className="h-9 text-sm rounded-xl bg-background/50"
                  />
                </div>

                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">
                    Consumer Key {settings.wcConsumerKeySet && <span className="text-green-400 normal-case font-normal">(currently saved — enter new key to replace)</span>}
                  </label>
                  <Input
                    value={wcKey}
                    onChange={e => setWcKey(e.target.value)}
                    placeholder="ck_xxxxxxxxxxxxxxxxxxxx"
                    className="h-9 text-sm rounded-xl bg-background/50 font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">
                    Consumer Secret {settings.wcConsumerSecretSet && <span className="text-green-400 normal-case font-normal">(currently saved — enter new secret to replace)</span>}
                  </label>
                  <div className="relative">
                    <Input
                      type={showWcSecret ? "text" : "password"}
                      value={wcSecret}
                      onChange={e => setWcSecret(e.target.value)}
                      placeholder="cs_xxxxxxxxxxxxxxxxxxxx"
                      className="h-9 text-sm rounded-xl bg-background/50 font-mono text-xs pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowWcSecret(s => !s)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      {showWcSecret ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">
                    WooCommerce Webhook Secret {settings.wcWebhookSecretSet && <span className="text-green-400 normal-case font-normal">(saved — leave blank to retain)</span>}
                  </label>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={wcWebhookSecret}
                    onChange={e => setWcWebhookSecret(e.target.value)}
                    placeholder={settings.wcWebhookSecretSet ? "••••••••••••••••" : "Enter the secret configured on the Woo webhook"}
                    className="h-9 text-sm rounded-xl bg-background/50 font-mono text-xs"
                  />
                  <p className="mt-1 text-[11px] text-muted-foreground">The signing secret is encrypted for this tenant and never displayed after saving.</p>
                </div>

                <div className="text-[11px] text-muted-foreground leading-relaxed bg-muted/20 rounded-xl p-3 border border-border/30">
                  <strong>How to get your keys:</strong> WooCommerce → Settings → Advanced → REST API → Add Key. Set Permissions to <strong>Read</strong>.{" "}
                  <a
                    href={(() => { try { return new URL("/wp-admin/admin.php?page=wc-settings&tab=advanced&section=keys", wcStoreUrl).toString(); } catch { return undefined; } })()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline text-primary"
                  >
                    Open this store’s WooCommerce settings ↗
                  </a>
                </div>

                {wcError && (
                  <div className="p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-red-400 text-xs">{wcError}</div>
                )}

                {wcTestResult && (
                  <div className={`p-3 rounded-xl text-xs ${wcTestResult.ok ? "border border-green-500/30 bg-green-500/10 text-green-400" : "border border-red-500/30 bg-red-500/10 text-red-400"}`}>
                    {wcTestResult.ok ? "✓ " : "✗ "}{wcTestResult.message}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 items-center">
                  <Button
                    onClick={saveWooCredentials}
                    disabled={wcSaving || !wcStoreUrl.trim() || ((!settings.wcConsumerKeySet || !settings.wcConsumerSecretSet) && (!wcKey.trim() || !wcSecret.trim())) || (Boolean(wcKey.trim()) !== Boolean(wcSecret.trim()))}
                    className="gap-2 rounded-xl"
                  >
                    {wcSaving ? <RefreshCw size={14} className="animate-spin" /> : wcSaved ? <CheckCircle2 size={14} /> : <Save size={14} />}
                    {wcSaved ? "Credentials Saved!" : wcSaving ? "Saving..." : "Save WooCommerce Credentials"}
                  </Button>

                  <Button
                    onClick={testWooConnection}
                    disabled={wcTesting || (!settings.wcConsumerKeySet && !wcKey)}
                    variant="outline"
                    className="gap-2 rounded-xl"
                  >
                    {wcTesting ? <RefreshCw size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                    {wcTesting ? "Testing..." : "Test Connection"}
                  </Button>

                  <div className="flex items-center gap-2 ml-auto">
                    <span className="text-xs text-muted-foreground">Enabled</span>
                    <Switch
                      checked={settings.wcEnabled}
                      onCheckedChange={v => void toggleWooEnabled(v)}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </TabsContent>

        {/* AI Concierge */}
        <TabsContent value="ai">
          <div className="glass-card rounded-2xl p-5 border border-border/40 space-y-4">
            <div>
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-1">AI Concierge System Prompt</div>
              <div className="text-[11px] text-muted-foreground leading-relaxed">
                Controls how Zappy (the customer-facing AI order helper) introduces itself and what rules it follows. Leave blank to use the built-in default prompt.
              </div>
            </div>

            <div className="text-[11px] text-muted-foreground bg-muted/20 rounded-xl p-3 border border-border/30 leading-relaxed">
              <strong>Placeholders:</strong> <code className="px-1 py-0.5 rounded bg-background/50 font-mono">{"{{itemCount}}"}</code> — number of available items.{" "}
              <code className="px-1 py-0.5 rounded bg-background/50 font-mono">{"{{catalog}}"}</code> — bulleted catalog summary (name, category, price). Both are substituted server-side at request time.
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest">Prompt</label>
                <span className={`text-[10px] ${(settings.aiConciergePrompt?.length ?? 0) > AI_PROMPT_MAX_CHARS ? "text-red-400" : "text-muted-foreground"}`}>
                  {settings.aiConciergePrompt?.length ?? 0} / {AI_PROMPT_MAX_CHARS}
                </span>
              </div>
              <textarea
                value={settings.aiConciergePrompt ?? ""}
                onChange={e => set("aiConciergePrompt", e.target.value)}
                placeholder="Leave blank to use the built-in default prompt."
                rows={14}
                maxLength={AI_PROMPT_MAX_CHARS}
                className="w-full text-xs font-mono rounded-xl bg-background/50 border border-border/40 p-3 leading-relaxed focus:outline-none focus:ring-1 focus:ring-primary/40"
              />
              {settings.aiConciergePromptIsDefault && (
                <div className="text-[10px] text-muted-foreground mt-1">
                  Currently using the built-in default prompt.
                </div>
              )}
            </div>

            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => set("aiConciergePrompt", null)}
                disabled={settings.aiConciergePromptIsDefault && !settings.aiConciergePrompt}
                className="rounded-xl gap-2"
              >
                Reset to default
              </Button>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
