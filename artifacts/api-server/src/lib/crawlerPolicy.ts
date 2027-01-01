import { db, globalCrawlerSettingsTable, tenantsTable, type GlobalCrawlerSettings } from "@workspace/db";
import { eq } from "drizzle-orm";

export type CrawlerSettings = {
  searchIndexingEnabled: boolean;
  searchFollowingEnabled: boolean;
  aiTrainingCrawlingEnabled: boolean;
  aiSearchCrawlingEnabled: boolean;
  imageIndexingEnabled: boolean;
  searchPreviewsEnabled: boolean;
  publicSitemapEnabled: boolean;
  fullCrawlerRestrictionEnabled: boolean;
  deindexingEnabled: boolean;
};

export type TenantCrawlerSettings = Pick<CrawlerSettings,
  "searchIndexingEnabled" | "searchFollowingEnabled" | "aiTrainingCrawlingEnabled" |
  "aiSearchCrawlingEnabled" | "imageIndexingEnabled" | "searchPreviewsEnabled" | "publicSitemapEnabled">;

export const DEFAULT_GLOBAL_CRAWLER_SETTINGS: CrawlerSettings = {
  searchIndexingEnabled: false, searchFollowingEnabled: false,
  aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false,
  imageIndexingEnabled: false, searchPreviewsEnabled: false, publicSitemapEnabled: false,
  fullCrawlerRestrictionEnabled: false, deindexingEnabled: true,
};
export const DEFAULT_TENANT_CRAWLER_SETTINGS: TenantCrawlerSettings = {
  searchIndexingEnabled: false, searchFollowingEnabled: false,
  aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false,
  imageIndexingEnabled: false, searchPreviewsEnabled: false, publicSitemapEnabled: false,
};

const BOOL_KEYS = Object.keys(DEFAULT_TENANT_CRAWLER_SETTINGS) as Array<keyof TenantCrawlerSettings>;

export function tenantCrawlerSettings(value: unknown): TenantCrawlerSettings {
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>).crawlerVisibility : undefined;
  const policy = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return BOOL_KEYS.reduce<TenantCrawlerSettings>((settings, key) => {
    settings[key] = policy[key] === true;
    return settings;
  }, { ...DEFAULT_TENANT_CRAWLER_SETTINGS });
}

function globalSettings(value: GlobalCrawlerSettings | undefined): CrawlerSettings {
  if (!value) return { ...DEFAULT_GLOBAL_CRAWLER_SETTINGS };
  return {
    searchIndexingEnabled: value.searchIndexingEnabled,
    searchFollowingEnabled: value.searchFollowingEnabled,
    aiTrainingCrawlingEnabled: value.aiTrainingCrawlingEnabled,
    aiSearchCrawlingEnabled: value.aiSearchCrawlingEnabled,
    imageIndexingEnabled: value.imageIndexingEnabled,
    searchPreviewsEnabled: value.searchPreviewsEnabled,
    publicSitemapEnabled: value.publicSitemapEnabled,
    fullCrawlerRestrictionEnabled: value.fullCrawlerRestrictionEnabled,
    deindexingEnabled: value.deindexingEnabled,
  };
}

export async function getGlobalCrawlerSettings(): Promise<{ settings: CrawlerSettings; available: boolean; updatedAt: Date | null; updatedByUserId: number | null }> {
  try {
    const [row] = await db.select().from(globalCrawlerSettingsTable).where(eq(globalCrawlerSettingsTable.id, 1)).limit(1);
    return { settings: globalSettings(row), available: !!row, updatedAt: row?.updatedAt ?? null, updatedByUserId: row?.updatedByUserId ?? null };
  } catch {
    // A missing migration or unavailable store must never expose a storefront.
    return { settings: { ...DEFAULT_GLOBAL_CRAWLER_SETTINGS }, available: false, updatedAt: null, updatedByUserId: null };
  }
}

export type EffectiveCrawlerPolicy = CrawlerSettings & TenantCrawlerSettings & {
  source: "public" | "private_or_nonproduction" | "settings_unavailable";
  robotsDirectives: string[];
  tenantRestrictions: Array<keyof TenantCrawlerSettings>;
};

export function resolveCrawlerPolicy(input: {
  isPublicStorefront: boolean;
  environment?: string;
  settingsAvailable: boolean;
  global: CrawlerSettings;
  tenant?: TenantCrawlerSettings;
}): EffectiveCrawlerPolicy {
  const tenant = input.tenant ?? DEFAULT_TENANT_CRAWLER_SETTINGS;
  const privateOrNonProduction = !input.isPublicStorefront || (input.environment ?? process.env.NODE_ENV ?? "production") !== "production";
  const unavailable = !input.settingsAvailable;
  const hardRestricted = privateOrNonProduction || unavailable || input.global.fullCrawlerRestrictionEnabled;
  const indexing = !hardRestricted && !input.global.deindexingEnabled && input.global.searchIndexingEnabled && tenant.searchIndexingEnabled;
  const following = !hardRestricted && input.global.searchFollowingEnabled && tenant.searchFollowingEnabled;
  const images = indexing && input.global.imageIndexingEnabled && tenant.imageIndexingEnabled;
  const previews = indexing && input.global.searchPreviewsEnabled && tenant.searchPreviewsEnabled;
  const aiTraining = !hardRestricted && input.global.aiTrainingCrawlingEnabled && tenant.aiTrainingCrawlingEnabled;
  const aiSearch = !hardRestricted && input.global.aiSearchCrawlingEnabled && tenant.aiSearchCrawlingEnabled;
  const sitemap = indexing && input.global.publicSitemapEnabled && tenant.publicSitemapEnabled;
  const directives: string[] = [];
  if (!indexing) directives.push("noindex");
  if (!following) directives.push("nofollow");
  if (!images) directives.push("noimageindex");
  if (!previews) directives.push("nosnippet", "noarchive");
  if (!aiTraining) directives.push("Google-Extended: none", "GPTBot: none");
  if (!aiSearch) directives.push("Googlebot: noindex", "OAI-SearchBot: none");
  return {
    ...input.global, ...tenant,
    searchIndexingEnabled: indexing, searchFollowingEnabled: following,
    imageIndexingEnabled: images, searchPreviewsEnabled: previews,
    aiTrainingCrawlingEnabled: aiTraining, aiSearchCrawlingEnabled: aiSearch,
    publicSitemapEnabled: sitemap,
    source: privateOrNonProduction ? "private_or_nonproduction" : unavailable ? "settings_unavailable" : "public",
    robotsDirectives: directives,
    tenantRestrictions: BOOL_KEYS.filter(key => tenant[key] && !({ searchIndexingEnabled: indexing, searchFollowingEnabled: following, imageIndexingEnabled: images, searchPreviewsEnabled: previews, aiTrainingCrawlingEnabled: aiTraining, aiSearchCrawlingEnabled: aiSearch, publicSitemapEnabled: sitemap } as TenantCrawlerSettings)[key]),
  };
}

/** Permission ceiling if a tenant explicitly opts in; never used as effective policy. */
export function crawlerPolicyPermissionCeiling(input: Omit<Parameters<typeof resolveCrawlerPolicy>[0], "tenant">): TenantCrawlerSettings {
  const optedIn = Object.fromEntries(BOOL_KEYS.map(key => [key, true])) as TenantCrawlerSettings;
  const ceiling = resolveCrawlerPolicy({ ...input, tenant: optedIn });
  return Object.fromEntries(BOOL_KEYS.map(key => [key, ceiling[key]])) as TenantCrawlerSettings;
}

export async function getTenantCrawlerPolicy(tenantId: number, isPublicStorefront = true): Promise<EffectiveCrawlerPolicy> {
  const global = await getGlobalCrawlerSettings();
  try {
    const [tenant] = await db.select({ settings: tenantsTable.settings }).from(tenantsTable).where(eq(tenantsTable.id, tenantId)).limit(1);
    if (!tenant) return resolveCrawlerPolicy({ isPublicStorefront, settingsAvailable: false, global: global.settings });
    return resolveCrawlerPolicy({ isPublicStorefront, settingsAvailable: global.available, global: global.settings, tenant: tenantCrawlerSettings(tenant.settings) });
  } catch {
    return resolveCrawlerPolicy({ isPublicStorefront, settingsAvailable: false, global: global.settings });
  }
}

export function applyCrawlerHeaders(res: { setHeader(name: string, value: string): unknown }, policy: EffectiveCrawlerPolicy): void {
  res.setHeader("X-Robots-Tag", policy.robotsDirectives.join(", "));
  // Policies are host/tenant specific; never permit a shared response cache.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Host");
}
