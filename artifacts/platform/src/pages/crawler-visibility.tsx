import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/react";
import { AlertTriangle, Save, Search } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

type TenantPolicy = Record<"searchIndexingEnabled" | "searchFollowingEnabled" | "imageIndexingEnabled" | "searchPreviewsEnabled" | "aiTrainingCrawlingEnabled" | "aiSearchCrawlingEnabled" | "publicSitemapEnabled", boolean>;
type GlobalPolicy = TenantPolicy & { fullCrawlerRestrictionEnabled: boolean; deindexingEnabled: boolean };
type Audit = { actorEmail: string; createdAt: string };
const TENANT_DEFAULT: TenantPolicy = { searchIndexingEnabled: false, searchFollowingEnabled: false, imageIndexingEnabled: false, searchPreviewsEnabled: false, aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false, publicSitemapEnabled: false };
const GLOBAL_DEFAULT: GlobalPolicy = { ...TENANT_DEFAULT, fullCrawlerRestrictionEnabled: false, deindexingEnabled: true };
const labels: Record<keyof GlobalPolicy, string> = {
  searchIndexingEnabled: "Allow search engine indexing", searchFollowingEnabled: "Allow search engines to follow links",
  imageIndexingEnabled: "Allow image indexing", searchPreviewsEnabled: "Allow search result previews",
  aiTrainingCrawlingEnabled: "Allow AI training crawlers", aiSearchCrawlingEnabled: "Allow AI search crawlers",
  publicSitemapEnabled: "Include this storefront in its public sitemap",
  fullCrawlerRestrictionEnabled: "Full crawler restriction mode", deindexingEnabled: "Deindex existing pages",
};

async function request(path: string, token: string | null, init?: RequestInit) {
  const response = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init?.headers ?? {}) } });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Unable to save crawler policy");
  return body;
}

function Controls<T extends TenantPolicy>({ value, disabled, onChange }: { value: T; disabled?: Partial<Record<keyof T, boolean>>; onChange: (next: T) => void }) {
  return <div className="space-y-3">{(Object.keys(value) as Array<keyof T>).map((key) => <label key={String(key)} className="flex items-center justify-between rounded-lg border p-3 text-sm"><span>{labels[key as keyof GlobalPolicy]}</span><Switch checked={value[key] === true} disabled={disabled?.[key]} aria-label={labels[key as keyof GlobalPolicy]} onCheckedChange={(checked) => onChange({ ...value, [key]: checked })} /></label>)}</div>;
}

function AuditNote({ audit }: { audit: Audit | null }) {
  return audit && <p className="text-xs text-muted-foreground">Last changed by {audit.actorEmail} on {new Date(audit.createdAt).toLocaleString()}.</p>;
}

function TenantCrawlerVisibility({ refresh }: { refresh: number }) {
  const { getToken } = useAuth();
  const [policy, setPolicy] = useState<TenantPolicy>(TENANT_DEFAULT);
  const [effective, setEffective] = useState<TenantPolicy | null>(null);
  const [ceiling, setCeiling] = useState<TenantPolicy | null>(null);
  const [lastModified, setLastModified] = useState<Audit | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    setEffective(null);
    setCeiling(null);
    try {
      const data = await request("/api/settings/crawler-visibility", await getToken());
      setPolicy(data.tenant);
      setEffective(data.effective);
      setCeiling(data.permissionCeiling);
      setLastModified(data.lastModified);
    } catch (e) { setMessage((e as Error).message); }
  }, [getToken]);
  useEffect(() => { void load(); }, [load, refresh]);
  // A permission whose current tenant setting is off is not necessarily globally
  // blocked. The API exposes the permission ceiling separately from actual policy.
  // Also allow revoking an existing opt-in while the global policy blocks it.
  const disabled = Object.fromEntries((Object.keys(policy) as Array<keyof TenantPolicy>).map(key => [key, saving || !ceiling || (!policy[key] && !ceiling[key])])) as Partial<Record<keyof TenantPolicy, boolean>>;
  return <section aria-label="Storefront crawler visibility" className="space-y-4 rounded-xl border p-5">
    <div><h2 className="text-lg font-bold">Storefront crawler visibility</h2><p className="text-sm text-muted-foreground">Your storefront remains private by default. Global restrictions always take precedence.</p></div>
    {effective && <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm"><strong>Effective policy:</strong> indexing {effective.searchIndexingEnabled ? "enabled" : "disabled"}; link following {effective.searchFollowingEnabled ? "enabled" : "disabled"}; AI crawling {effective.aiTrainingCrawlingEnabled || effective.aiSearchCrawlingEnabled ? "partially enabled" : "disabled"}; sitemap {effective.publicSitemapEnabled ? "available" : "unavailable"}. You may opt in only if allowed by the system policy.</div>}
    <AuditNote audit={lastModified} />
    <Controls<TenantPolicy> value={policy} disabled={disabled} onChange={setPolicy} />
    <Button disabled={!ceiling || saving} onClick={async () => {
      setSaving(true);
      try {
        await request("/api/settings/crawler-visibility", await getToken(), { method: "PATCH", body: JSON.stringify(policy) });
        setMessage("Saved");
        await load();
      } catch (e) { setMessage((e as Error).message); }
      finally { setSaving(false); }
    }}><Save className="mr-2 h-4 w-4" />Save storefront policy</Button>
    {!ceiling && <Button variant="outline" onClick={() => void load()}>Reload storefront policy</Button>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}

function GlobalCrawlerVisibility({ onSaved }: { onSaved: () => void }) {
  const { getToken } = useAuth();
  const [policy, setPolicy] = useState<GlobalPolicy>(GLOBAL_DEFAULT);
  const [lastModified, setLastModified] = useState<Audit | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    setAvailable(false);
    try {
      const data = await request("/api/settings/crawler-visibility/global", await getToken());
      setPolicy(data.settings);
      setLastModified(data.lastModified);
      setAvailable(data.available === true);
      if (!data.available) setMessage("Global crawler settings are unavailable.");
    } catch (e) { setMessage((e as Error).message); }
  }, [getToken]);
  useEffect(() => { void load(); }, [load]);
  const disabled = Object.fromEntries(Object.keys(policy).map(key => [key, !available || saving])) as Partial<Record<keyof GlobalPolicy, boolean>>;
  return <section aria-label="Global crawler policy" className="space-y-4 rounded-xl border p-5">
    <div><h2 className="text-lg font-bold">Global crawler policy</h2><p className="text-sm text-muted-foreground">Only global administrators can modify this system-wide policy. Enabling a permission never opts tenants in automatically.</p></div>
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm"><AlertTriangle className="mr-2 inline h-4 w-4" /><strong>Full crawler restriction</strong> blocks crawling and can prevent crawlers from discovering noindex directives. Use deindexing when you need search engines to see removal directives.</div>
    <AuditNote audit={lastModified} />
    <Controls<GlobalPolicy> value={policy} disabled={disabled} onChange={setPolicy} />
    <Button disabled={!available || saving} onClick={async () => {
      setSaving(true);
      try {
        await request("/api/settings/crawler-visibility/global", await getToken(), { method: "PATCH", body: JSON.stringify(policy) });
        setMessage("Saved");
        // PATCH returns a DB row (id/timestamps), not a controls object.
        await load();
        onSaved();
      } catch (e) { setMessage((e as Error).message); }
      finally { setSaving(false); }
    }}><Save className="mr-2 h-4 w-4" />Save global policy</Button>
    {!available && <Button variant="outline" onClick={() => void load()}>Reload global policy</Button>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}

export function CrawlerSettingsPage({ globalAdmin, tenantId }: { globalAdmin: boolean; tenantId?: number | null }) {
  const [refresh, setRefresh] = useState(0);
  const hasTenant = Number.isInteger(tenantId) && Number(tenantId) > 0;
  return <main className="mx-auto max-w-3xl space-y-5 p-6">
    <Link href="/admin/settings" className="text-sm font-semibold text-primary underline">Back to Admin Settings</Link>
    <h1 className="flex items-center gap-2 text-2xl font-bold"><Search /> Crawler Policy</h1>
    <p className="text-sm text-muted-foreground">Manage search visibility and AI crawler permissions, independently of account authentication.</p>
    {globalAdmin && <GlobalCrawlerVisibility onSaved={() => setRefresh(n => n + 1)} />}
    {hasTenant ? <TenantCrawlerVisibility key={tenantId} refresh={refresh} /> : <p className="rounded-lg border p-4 text-sm">Storefront policy requires an assigned tenant.</p>}
  </main>;
}
