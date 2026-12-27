import { useGetCurrentUser } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Bell, Shield, Fingerprint, User as UserIcon, Upload, Wrench } from "lucide-react";
import { useEffect, useState } from "react";
import { useAuth, useClerk, useUser } from "@clerk/react";
import { repairPushNotifications } from "@/lib/pwaPushRepair";

type ClaimReadiness = { shiftActive:boolean; pushOptIn:boolean; pushSubscribed:boolean; pushProviderConfigured:boolean;
  smsOptIn:boolean; phoneVerified:boolean; smsTenantEnabled:boolean; smsProviderConfigured:boolean };
const staffRoles = ["csr","supervisor","admin","global_admin"];
type InAppAlertMode = "silent" | "sound" | "vibrate" | "sound_vibrate";
type NotificationPreferences = {
  inAppAlerts: boolean;
  smsTexts: boolean;
  pickupReminderSms: boolean;
  emails: boolean;
  inAppAlertMode: InAppAlertMode;
};

const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  inAppAlerts: true,
  smsTexts: true,
  pickupReminderSms: false,
  emails: true,
  inAppAlertMode: "sound",
};

function normalizeNotificationPreferences(raw: unknown): NotificationPreferences {
  if (!raw || typeof raw !== "object") return DEFAULT_NOTIFICATION_PREFERENCES;
  const prefs = raw as Partial<NotificationPreferences> & { orderAlerts?: string };
  return {
    inAppAlerts: typeof prefs.inAppAlerts === "boolean" ? prefs.inAppAlerts : true,
    smsTexts: typeof prefs.smsTexts === "boolean" ? prefs.smsTexts : true,
    pickupReminderSms: prefs.pickupReminderSms === true,
    emails: typeof prefs.emails === "boolean" ? prefs.emails : true,
    inAppAlertMode: prefs.inAppAlertMode === "silent" || prefs.inAppAlertMode === "sound" || prefs.inAppAlertMode === "vibrate" || prefs.inAppAlertMode === "sound_vibrate"
      ? prefs.inAppAlertMode
      : prefs.orderAlerts === "silent" || prefs.orderAlerts === "sound" || prefs.orderAlerts === "vibrate" ? prefs.orderAlerts : "sound",
  };
}

export default function Account() {
  const { data: user, isLoading, refetch } = useGetCurrentUser({ query: { queryKey: ["getCurrentUser"] } });
  const { getToken } = useAuth();
  const { openUserProfile } = useClerk();
  const { isLoaded: clerkLoaded, user: clerkUser } = useUser();

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [profileImageUploadId, setProfileImageUploadId] = useState<string | null>(null);
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreferences>(DEFAULT_NOTIFICATION_PREFERENCES);
  const [saving, setSaving] = useState(false);
  const [repairingPush, setRepairingPush] = useState(false);
  const [claimReadiness, setClaimReadiness] = useState<ClaimReadiness | null>(null);
  const [claimReadinessMessage, setClaimReadinessMessage] = useState("");
  const [checkingClaimReadiness, setCheckingClaimReadiness] = useState(false);
  const [pushRepairMsg, setPushRepairMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (user) {
      setFirstName(user.firstName ?? "");
      setLastName(user.lastName ?? "");
      setContactPhone(user.contactPhone ?? "");
      setAvatarUrl(user.avatarUrl ?? "");
      setProfileImageUploadId(null);
      const prefs = normalizeNotificationPreferences(user.notificationPreferences);
      // Staff SMS is explicit opt-in; don't display a legacy inferred "On".
      if (staffRoles.includes(user.role) && (user.notificationPreferences as Partial<NotificationPreferences> | null)?.smsTexts !== true) prefs.smsTexts = false;
      setNotificationPreferences(prefs);
      localStorage.setItem("notification_preferences", JSON.stringify(prefs));
    }
  }, [user]);

  useEffect(() => {
    const savedPrefs = localStorage.getItem("notification_preferences");
    if (savedPrefs) {
      try {
        const parsed = normalizeNotificationPreferences(JSON.parse(savedPrefs));
        setNotificationPreferences(parsed);
        return;
      } catch {
        // Fall through to the legacy single-mode preference.
      }
    }
    const legacy = localStorage.getItem("notification_mode");
    if (legacy === "silent" || legacy === "sound" || legacy === "vibrate") {
      setNotificationPreferences({ ...DEFAULT_NOTIFICATION_PREFERENCES, inAppAlertMode: legacy });
    }
  }, []);

  if (isLoading) return <div className="p-8 font-mono text-xs uppercase tracking-widest text-muted-foreground animate-pulse text-center mt-20">Loading profile...</div>;
  if (!user) return null;

  const dirty =
    firstName !== (user.firstName ?? "") ||
    lastName !== (user.lastName ?? "") ||
    contactPhone !== (user.contactPhone ?? "") ||
    avatarUrl !== (user.avatarUrl ?? "") || profileImageUploadId !== null;

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const token = await getToken();
      const res = await fetch(`${import.meta.env.BASE_URL}api/users/me`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          firstName: firstName.trim() || null,
          lastName: lastName.trim() || null,
          contactPhone: contactPhone.trim() || null,
          ...(profileImageUploadId ? { profileImageUploadId } : {}),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error ?? "Failed to save");
      }
      await refetch();
      setProfileImageUploadId(null);
      setMsg({ kind: "ok", text: "Profile saved." });
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "Failed to save" });
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    setFirstName(user?.firstName ?? "");
    setLastName(user?.lastName ?? "");
    setContactPhone(user?.contactPhone ?? "");
    setAvatarUrl(user?.avatarUrl ?? "");
    setProfileImageUploadId(null);
    setMsg(null);
  }

  async function uploadAvatar(file: File | null) {
    if (!file) return;
    if (file.size > 3_000_000) {
      setMsg({ kind: "err", text: "Choose a PNG, JPEG, or WebP image up to 3 MB." });
      return;
    }
    try {
      const token = await getToken();
      const formData = new FormData();
      formData.set("file", file);
      formData.set("email", user?.email ?? "");
      const response = await fetch(`${import.meta.env.BASE_URL}api/profile-images`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || typeof body.uploadId !== "string") throw new Error(body.error ?? "Profile picture upload failed.");
      setProfileImageUploadId(body.uploadId);
      setAvatarUrl(`/api/profile-images/${body.uploadId}`);
      setMsg(null);
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "Profile picture upload failed." });
    }
  }

  async function saveNotificationPreferences(next: NotificationPreferences) {
    setNotificationPreferences(next);
    setClaimReadiness(null);
    localStorage.setItem("notification_preferences", JSON.stringify(next));
    setMsg(null);
    try {
      const token = await getToken();
      const res = await fetch(`${import.meta.env.BASE_URL}api/users/me`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ notificationPreferences: next }),
      });
      if (!res.ok) throw new Error("Failed to save notification settings");
      await refetch();
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : "Failed to save notification settings" });
    }
  }


  async function repairPush() {
    setRepairingPush(true);
    setPushRepairMsg(null);
    try {
      const result = await repairPushNotifications(getToken);
      setPushRepairMsg({ kind: result.ok ? "ok" : "err", text: result.message });
    } catch (e) {
      setPushRepairMsg({ kind: "err", text: e instanceof Error ? e.message : "Could not repair push notifications." });
    } finally {
      setRepairingPush(false);
    }
  }

  async function checkClaimReadiness() {
    setCheckingClaimReadiness(true);
    setClaimReadiness(null);
    setClaimReadinessMessage("");
    try {
      const token = await getToken();
      const response = await fetch(`${import.meta.env.BASE_URL}api/pwa/push/claim-alert-readiness`, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error("Could not check CSR alert readiness.");
      setClaimReadiness(await response.json());
    } catch (error) { setClaimReadinessMessage(error instanceof Error ? error.message : "Could not check CSR alert readiness."); }
    finally { setCheckingClaimReadiness(false); }
  }

  const initials = `${(user.firstName ?? "").charAt(0)}${(user.lastName ?? "").charAt(0)}`.toUpperCase() || (user.email ?? "U").charAt(0).toUpperCase();

  return (
    <div className="space-y-8 max-w-4xl mx-auto">
      <div className="border-b border-border/50 pb-6">
        <h1 className="text-3xl font-bold tracking-tight mb-2" data-testid="text-title">Account Settings</h1>
        <p className="text-muted-foreground" data-testid="text-subtitle">Manage your profile and security preferences.</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        <Card className="rounded-sm border-border/50 shadow-sm">
          <CardHeader className="bg-muted/10 border-b border-border/50 pb-3 flex flex-row items-center gap-3">
            <Fingerprint size={16} className="text-muted-foreground" />
            <CardTitle className="text-sm font-semibold uppercase tracking-wider">Profile Details</CardTitle>
          </CardHeader>
          <CardContent className="pt-6 space-y-5">
            <div className="flex items-center gap-4">
              <Avatar className="h-16 w-16 rounded-sm">
                {avatarUrl ? <AvatarImage src={avatarUrl} alt="Profile avatar" /> : null}
                <AvatarFallback className="rounded-sm font-mono text-sm">{initials}</AvatarFallback>
              </Avatar>
              <div className="flex-1">
                <span className="text-[10px] font-mono font-medium text-muted-foreground mb-1 uppercase tracking-widest block">Profile picture</span>
                <label className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-widest text-primary hover:underline cursor-pointer mt-2">
                  <Upload size={12} />
                  Upload image
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="sr-only"
                    onChange={(e) => uploadAvatar(e.target.files?.[0] ?? null)}
                    data-testid="input-avatar-file"
                  />
                </label>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label htmlFor="first-name" className="text-[10px] font-mono font-medium text-muted-foreground mb-1 uppercase tracking-widest block">First Name</Label>
                <Input
                  id="first-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  className="rounded-sm h-9"
                  data-testid="input-first-name"
                />
              </div>
              <div>
                <Label htmlFor="last-name" className="text-[10px] font-mono font-medium text-muted-foreground mb-1 uppercase tracking-widest block">Last Name</Label>
                <Input
                  id="last-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                  className="rounded-sm h-9"
                  data-testid="input-last-name"
                />
              </div>
            </div>

            <div>
              <Label htmlFor="contact-phone" className="text-[10px] font-mono font-medium text-muted-foreground mb-1 uppercase tracking-widest block">Mobile Number (SMS)</Label>
              <Input
                id="contact-phone"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
                placeholder="+1 555 000 0000"
                className="rounded-sm font-mono text-sm h-9"
                data-testid="input-phone"
              />
              <p className="text-[10px] text-muted-foreground mt-1 leading-relaxed">
                Used for order confirmations, status updates, and courier tracking links.
              </p>
            </div>

            <div className="border-t border-border/50 pt-4 space-y-3">
              <div>
                <div className="text-[10px] font-mono font-medium text-muted-foreground mb-1 uppercase tracking-widest">Email Address</div>
                <div className="font-medium text-sm font-mono" data-testid="text-email">{user.email}</div>
                <div className="text-[10px] text-muted-foreground mt-1">Managed by your sign-in provider.</div>
              </div>
              <div>
                <div className="text-[10px] font-mono font-medium text-muted-foreground mb-2 uppercase tracking-widest">Assigned Role</div>
                <Badge variant="secondary" className="uppercase text-[10px] tracking-widest px-2 py-0.5 rounded-sm">{user.role.replace(/_/g, " ")}</Badge>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <Button
                size="sm"
                onClick={save}
                disabled={!dirty || saving}
                className="rounded-sm text-xs uppercase tracking-wider font-semibold"
                data-testid="button-save-profile"
              >
                {saving ? "Saving…" : "Save Changes"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={reset}
                disabled={!dirty || saving}
                className="rounded-sm text-xs uppercase tracking-wider"
                data-testid="button-reset-profile"
              >
                Reset
              </Button>
              {msg && (
                <span
                  className={`text-xs font-mono ml-2 ${msg.kind === "err" ? "text-destructive" : "text-green-600"}`}
                  data-testid="text-profile-msg"
                >
                  {msg.text}
                </span>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-sm border-border/50 shadow-sm h-fit">
          <CardHeader className="bg-muted/10 border-b border-border/50 pb-3 flex flex-row items-center gap-3">
            <Shield size={16} className="text-muted-foreground" />
            <CardTitle className="text-sm font-semibold uppercase tracking-wider">Access Security</CardTitle>
          </CardHeader>
          <CardContent className="pt-6 space-y-6">
            <div className="p-4 border rounded-sm flex items-start gap-4 bg-secondary/10 border-border/50">
              <div className="p-2 rounded-sm shrink-0 bg-muted text-muted-foreground">
                <Shield size={20} />
              </div>
              <div>
                <div className="font-semibold text-sm mb-1 uppercase tracking-wider">Sign-in security</div>
                <div className="text-xs text-muted-foreground leading-relaxed">
                  {!clerkLoaded || !clerkUser
                    ? "Checking sign-in security settings…"
                    : clerkUser.totpEnabled
                      ? "An authenticator app is registered with your sign-in provider."
                      : "An authenticator app is not registered with your sign-in provider."}
                </div>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Manage your password, available sign-in factors, and recovery options through the sign-in provider. Set up an authenticator app or supported passkey before you need to recover your account. Keep backup codes private and offline.
            </p>
            <Button
              type="button"
              onClick={() => openUserProfile()}
              disabled={!clerkLoaded || !clerkUser}
              className="w-full rounded-sm font-semibold uppercase tracking-wider text-xs h-10"
              data-testid="button-manage-sign-in-security"
            >
              Manage Sign-in Security
            </Button>
            <div className="text-[10px] text-muted-foreground font-mono uppercase tracking-widest flex items-center gap-2 pt-2 border-t border-border/50">
              <UserIcon size={12} /> Member since {new Date(user.createdAt).toLocaleDateString()}
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-sm border-border/50 shadow-sm h-fit md:col-span-2">
          <CardHeader className="bg-muted/10 border-b border-border/50 pb-3 flex flex-row items-center gap-3">
            <Bell size={16} className="text-muted-foreground" />
            <CardTitle className="text-sm font-semibold uppercase tracking-wider">Notification Settings</CardTitle>
          </CardHeader>
          <CardContent className="pt-6">
            <div className="space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {[
                  { key: "inAppAlerts", label: "In-App Alerts" },
                  { key: "smsTexts", label: "SMS Texts" },
                  { key: "emails", label: "Email" },
                ].map((channel) => (
                  <Button
                    key={channel.key}
                    type="button"
                    variant={notificationPreferences[channel.key as keyof NotificationPreferences] ? "default" : "outline"}
                    className="rounded-sm text-xs uppercase tracking-wider"
                    onClick={() => saveNotificationPreferences({ ...notificationPreferences, [channel.key]: !notificationPreferences[channel.key as keyof NotificationPreferences] } as NotificationPreferences)}
                    data-testid={`button-notification-${channel.key}`}
                  >
                    {channel.label}: {notificationPreferences[channel.key as keyof NotificationPreferences] ? "On" : "Off"}
                  </Button>
                ))}
              </div>
              {!staffRoles.includes(user?.role ?? "") && (
                <div className="rounded-sm border border-border/50 p-4 space-y-2">
                  <p className="text-sm font-medium">Pickup reminder text</p>
                  <p className="text-xs text-muted-foreground">Opt in to an automated SMS if your paid pickup order is still open 20 minutes after it is ready. Requires a verified phone in Manage Account and SMS Texts enabled. Message and data rates may apply.</p>
                  <Button type="button" variant={notificationPreferences.pickupReminderSms ? "default" : "outline"}
                    data-testid="button-notification-pickupReminderSms"
                    onClick={() => void saveNotificationPreferences({ ...notificationPreferences, pickupReminderSms: !notificationPreferences.pickupReminderSms, ...(!notificationPreferences.pickupReminderSms ? {smsTexts:true} : {}) })}>
                    Pickup reminder SMS: {notificationPreferences.pickupReminderSms ? "On" : "Off"}
                  </Button>
                </div>
              )}

              <div className="rounded-sm border border-border/50 bg-muted/10 p-4 space-y-3">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-[10px] font-mono font-medium text-muted-foreground uppercase tracking-widest">PWA Push Registration</div>
                    <p className="mt-1 text-xs text-muted-foreground">If permission is granted but diagnostics show no active subscription, repair will activate the service worker, subscribe this browser, and tie it to your account, company, and device.</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="rounded-sm text-xs uppercase tracking-wider shrink-0"
                    onClick={repairPush}
                    disabled={repairingPush}
                    data-testid="button-repair-push-notifications"
                  >
                    <Wrench size={14} className="mr-2" />
                    {repairingPush ? "Repairing…" : "Repair Push Notifications"}
                  </Button>
                </div>
                {pushRepairMsg && (
                  <div className={`text-xs font-mono ${pushRepairMsg.kind === "err" ? "text-destructive" : "text-green-600"}`} data-testid="text-push-repair-msg">
                    {pushRepairMsg.text}
                  </div>
                )}
              </div>

              {staffRoles.includes(user.role) && <div className="rounded-sm border border-border/50 bg-muted/10 p-4 space-y-3">
                <div className="text-xs font-medium">CSR order alert readiness</div>
                <Button type="button" variant="outline" onClick={checkClaimReadiness} disabled={checkingClaimReadiness}>{checkingClaimReadiness ? "Checking…" : "Check CSR alert readiness"}</Button>
                {claimReadinessMessage && <p role="status" className="text-xs text-destructive">{claimReadinessMessage}</p>}
                {claimReadiness && <ul className="text-xs space-y-1" role="status">
                  <li>Shift: {claimReadiness.shiftActive ? "Active" : "Not active — no claim alerts"}</li>
                  <li>Push provider: {claimReadiness.pushProviderConfigured ? "Ready" : "Ask the administrator to configure push"}</li>
                  <li>Push preference: {claimReadiness.pushOptIn ? "On" : "Turn on In-App Alerts"}</li>
                  <li>Push subscription: {claimReadiness.pushSubscribed ? "Registered" : "Run Repair Push Notifications on your device"}</li>
                  <li>SMS provider: {claimReadiness.smsProviderConfigured ? "Ready" : "Ask the administrator to configure SMS"}</li>
                  <li>Tenant SMS: {claimReadiness.smsTenantEnabled ? "Enabled" : "Ask the administrator to enable SMS escalation"}</li>
                  <li>SMS preference: {claimReadiness.smsOptIn ? "On" : "Turn on SMS Texts"}</li>
                  <li>Phone: {claimReadiness.phoneVerified ? "Verified match" : "Enable SMS Texts and save a contact phone matching a verified phone in Manage Sign-in Security"}</li>
                </ul>}
              </div>}

              <div className="space-y-2">
                <div className="text-[10px] font-mono font-medium text-muted-foreground uppercase tracking-widest">In-App Alert Mode</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    { value: "silent", label: "Silent" },
                    { value: "sound", label: "Sound" },
                    { value: "vibrate", label: "Vibrate" },
                    { value: "sound_vibrate", label: "Sound + Vibrate" },
                  ].map((option) => (
                    <Button
                      key={option.value}
                      type="button"
                      variant={notificationPreferences.inAppAlertMode === option.value ? "default" : "outline"}
                      className="rounded-sm text-xs uppercase tracking-wider"
                      onClick={() => saveNotificationPreferences({ ...notificationPreferences, inAppAlertMode: option.value as InAppAlertMode })}
                      data-testid={`button-notification-mode-${option.value}`}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
