import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@clerk/react";
import { AlertTriangle, Save, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

type TenantPolicy = Record<"searchIndexingEnabled" | "searchFollowingEnabled" | "imageIndexingEnabled" | "searchPreviewsEnabled" | "aiTrainingCrawlingEnabled" | "aiSearchCrawlingEnabled" | "publicSitemapEnabled", boolean>;
type GlobalPolicy = TenantPolicy & { fullCrawlerRestrictionEnabled: boolean; deindexingEnabled: boolean };
const TENANT_DEFAULT: TenantPolicy = { searchIndexingEnabled: false, searchFollowingEnabled: false, imageIndexingEnabled: false, searchPreviewsEnabled: false, aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false, publicSitemapEnabled: false };
const GLOBAL_DEFAULT: GlobalPolicy = { ...TENANT_DEFAULT, fullCrawlerRestrictionEnabled: false, deindexingEnabled: true };
const labels: Record<keyof TenantPolicy, string> = {
  searchIndexingEnabled: "Allow search engine indexing", searchFollowingEnabled: "Allow search engines to follow links",
  imageIndexingEnabled: "Allow image indexing", searchPreviewsEnabled: "Allow search result previews",
  aiTrainingCrawlingEnabled: "Allow AI training crawlers", aiSearchCrawlingEnabled: "Allow AI search crawlers",
  publicSitemapEnabled: "Include this storefront in its public sitemap",
};

async function request(path: string, token: string | null, init?: RequestInit) {
  const response = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init?.headers ?? {}) } });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Unable to save crawler policy");
  return body;
}

function Controls<T extends Record<string, boolean>>({ value, disabled, onChange }: { value: T; disabled?: Partial<Record<keyof T, boolean>>; onChange: (next: T) => void }) {
  return <div className="space-y-4">{(Object.keys(value) as Array<keyof T>).map((key) => <label key={String(key)} className="flex items-center justify-between rounded-lg border p-3 text-sm"><span>{labels[key as keyof TenantPolicy] ?? (key === "fullCrawlerRestrictionEnabled" ? "Full crawler restriction mode" : "Deindex existing pages")}</span><Switch checked={value[key]} disabled={disabled?.[key]} onCheckedChange={(checked) => onChange({ ...value, [key]: checked })} /></label>)}</div>;
}

export function TenantCrawlerVisibility() {
  const { getToken } = useAuth(); const [policy, setPolicy] = useState<TenantPolicy>(TENANT_DEFAULT); const [effective, setEffective] = useState<Record<string, unknown> | null>(null); const [lastModified, setLastModified] = useState<{ actorEmail: string; createdAt: string } | null>(null); const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => { try { const data = await request("/api/settings/crawler-visibility", await getToken()); setPolicy(data.tenant); setEffective(data.effective); setLastModified(data.lastModified); } catch (e) { setMessage((e as Error).message); } }, [getToken]);
  useEffect(() => { void load(); }, [load]);
  const disabled = Object.fromEntries(Object.keys(policy).map(key => [key, effective?.[key] !== true])) as Partial<Record<keyof TenantPolicy, boolean>>;
  return <main className="mx-auto max-w-3xl space-y-5 p-6"><div><h1 className="flex items-center gap-2 text-2xl font-bold"><Search /> Storefront crawler visibility</h1><p className="text-sm text-muted-foreground">Your storefront remains private by default. Global restrictions always take precedence.</p></div>{effective && <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm"><strong>Effective policy:</strong> indexing {effective.searchIndexingEnabled === true ? "enabled" : "disabled"}; link following {effective.searchFollowingEnabled === true ? "enabled" : "disabled"}; AI crawling {effective.aiTrainingCrawlingEnabled === true || effective.aiSearchCrawlingEnabled === true ? "partially enabled" : "disabled"}; sitemap {effective.publicSitemapEnabled === true ? "available" : "unavailable"}. Controls disabled below are restricted by the system policy.{lastModified && <span className="block mt-2">Last changed by {lastModified.actorEmail} on {new Date(lastModified.createdAt).toLocaleString()}.</span>}</div>}<Controls<TenantPolicy> value={policy} disabled={disabled} onChange={(next) => setPolicy(next)} /><Button onClick={async () => { try { await request("/api/settings/crawler-visibility", await getToken(), { method: "PATCH", body: JSON.stringify(policy) }); setMessage("Saved"); await load(); } catch (e) { setMessage((e as Error).message); } }}><Save className="mr-2 h-4 w-4" />Save policy</Button>{message && <p className="text-sm">{message}</p>}</main>;
}

export function GlobalCrawlerVisibility() {
  const { getToken } = useAuth(); const [policy, setPolicy] = useState<GlobalPolicy>(GLOBAL_DEFAULT); const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => { try { const data = await request("/api/settings/crawler-visibility/global", await getToken()); setPolicy(data.settings); } catch (e) { setMessage((e as Error).message); } }, [getToken]);
  useEffect(() => { void load(); }, [load]);
  return <main className="mx-auto max-w-3xl space-y-5 p-6"><div><h1 className="flex items-center gap-2 text-2xl font-bold"><Search /> Global crawler policy</h1><p className="text-sm text-muted-foreground">Only global administrators can modify this system-wide policy. Enabling a permission never opts tenants in automatically.</p></div><div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm"><AlertTriangle className="mr-2 inline h-4 w-4" /><strong>Full crawler restriction</strong> blocks crawling and can prevent crawlers from discovering noindex directives. Use deindexing when you need search engines to see removal directives.</div><Controls<GlobalPolicy> value={policy} onChange={(next) => setPolicy(next)} /><Button onClick={async () => { try { const data = await request("/api/settings/crawler-visibility/global", await getToken(), { method: "PATCH", body: JSON.stringify(policy) }); setPolicy(data); setMessage("Saved"); } catch (e) { setMessage((e as Error).message); } }}><Save className="mr-2 h-4 w-4" />Save global policy</Button>{message && <p className="text-sm">{message}</p>}</main>;
}
