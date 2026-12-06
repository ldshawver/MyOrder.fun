import { Router, type IRouter } from "express";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { db, catalogItemsTable, tenantsTable, tenantSettingsTable } from "@workspace/db";
import { normalizeStorefrontHost, resolvePublicStorefrontTenantIdForHost } from "../config/publicStorefrontBranding";

import { activeStorefrontClosure, loadStorefrontClosures } from "../lib/storefrontClosures";

import { holidayDisplay } from "../lib/holidayDecorations";
import { applyCrawlerHeaders, getTenantCrawlerPolicy, resolveCrawlerPolicy } from "../lib/crawlerPolicy";

const router: IRouter = Router();

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(24).default(12),
  category: z.string().trim().max(120).optional(),
  search: z.string().trim().max(100).optional(),
}).strict();

const publicItemSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  description: z.string().nullable(),
  category: z.string(),
  price: z.number().finite().nonnegative(),
  compareAtPrice: z.number().finite().nonnegative().nullable(),
  imageUrl: z.string().nullable(),
  isFeatured: z.boolean(),
}).strict();

const publicPageSchema = z.object({
  items: z.array(publicItemSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  categories: z.array(z.string()),
}).strict();

function safeImageUrl(value: string | null): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  if (candidate.startsWith("/") && !candidate.startsWith("//")) return candidate;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

type PublicCatalogRow = {
  id: number; luciferCruzName: string | null; luciferCruzDescription: string | null;
  luciferCruzCategory: string | null; luciferCruzImageUrl: string | null; name: string;
  description: string | null; category: string; imageUrl: string | null; price: string;
  compareAtPrice: string | null; isFeatured: boolean | null; metadata: unknown;
  isAvailable: boolean | null; wooProductId: string | null; wooVariationId: string | null;
};

/**
 * One storefront card per WooCommerce product. Variable products are stored as
 * a hidden parent row plus one sellable row per variation; listing those rows
 * individually made every size/colour look like a duplicate product. The card
 * shows the parent's name, description, category and image with the lowest
 * available variation price. A hidden or archived parent hides the product.
 */
export function collapseWooVariations<T extends PublicCatalogRow>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = row.wooProductId ?? `row:${row.id}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const cards: T[] = [];
  for (const group of groups.values()) {
    const parent = group.find(row => !row.wooVariationId);
    if (parent && !isPublished(parent)) continue;
    const sellable = group.filter(row => row.isAvailable === true && isPublished(row));
    if (sellable.length === 0) continue;
    const cheapest = sellable.reduce((best, row) => Number(row.price) < Number(best.price) ? row : best);
    const display = parent ?? cheapest;
    cards.push({
      ...display,
      price: cheapest.price,
      compareAtPrice: cheapest.compareAtPrice,
      luciferCruzImageUrl: display.luciferCruzImageUrl ?? cheapest.luciferCruzImageUrl,
      imageUrl: display.imageUrl ?? cheapest.imageUrl,
    });
  }
  return cards;
}

function isPublished(row: { metadata: unknown }): boolean {
  const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? row.metadata as Record<string, unknown>
    : {};
  return metadata.isVisible !== false
    && metadata.archived !== true
    && metadata.safeOnlyDuplicate !== true
    && metadata.mergedIntoCatalogItemId == null
    && metadata.complianceHold !== true;
}

async function tenantForPublicHost(host: string): Promise<number | null> {
  const records = await db.select({
    tenantId: tenantsTable.id,
    storefrontUrl: tenantSettingsTable.storefrontUrl,
    status: tenantsTable.status,
  }).from(tenantsTable).leftJoin(tenantSettingsTable, eq(tenantSettingsTable.tenantId, tenantsTable.id));
  const active = records.filter(record => record.status === "active");
  const configured = resolvePublicStorefrontTenantIdForHost(host, active.map(record => ({
    ...record, settings: null, publicBusinessName: null, businessDescription: null,
  })));
  if (configured) return configured;
  // The original myorder.fun deployment is single-tenant. A missing URL
  // configuration can resolve only when exactly one active tenant exists.
  return host === "myorder.fun" && active.length === 1 ? active[0].tenantId : null;
}

router.get("/public/storefront-closure", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const tenantId = host ? await tenantForPublicHost(host) : null;
  if (!tenantId) { res.status(404).json({ error: "Storefront not configured" }); return; }
  applyCrawlerHeaders(res, await getTenantCrawlerPolicy(tenantId));
  const settings = await loadStorefrontClosures(tenantId);
  res.json({ closure: activeStorefrontClosure(settings.windows) });
});

/** Internal NGINX auth-request target for host-specific platform responses. */
router.get("/public/crawler-policy", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const tenantId = host ? await tenantForPublicHost(host) : null;
  // Unknown hosts and failed lookups must produce a restrictive header rather
  // than an error page that could be cached without crawler controls.
  const policy = tenantId
    ? await getTenantCrawlerPolicy(tenantId)
    : resolveCrawlerPolicy({ isPublicStorefront: false, settingsAvailable: false, global: {
      searchIndexingEnabled: false, searchFollowingEnabled: false,
      aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false,
      imageIndexingEnabled: false, searchPreviewsEnabled: false, publicSitemapEnabled: false,
      fullCrawlerRestrictionEnabled: false, deindexingEnabled: true,
    } });
  applyCrawlerHeaders(res, policy);
  res.status(204).end();
});

router.get("/public/holiday-decorations", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const tenantId = host ? await tenantForPublicHost(host) : null;
  if (!tenantId) { res.status(404).json({ error: "Storefront not configured" }); return; }
  applyCrawlerHeaders(res, await getTenantCrawlerPolicy(tenantId));
  res.json(await holidayDisplay(tenantId));
});

/** A guest-only projection of published Lucifer Cruz storefront products. */
router.get("/public/catalog", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const query = querySchema.safeParse(req.query);
  if (!host || !query.success) {
    res.status(400).setHeader("Cache-Control", "no-store").json({ error: "Invalid catalog request" });
    return;
  }
  const tenantId = await tenantForPublicHost(host);
  if (!tenantId) {
    res.status(404).setHeader("Cache-Control", "no-store").json({ error: "Storefront not configured" });
    return;
  }
  applyCrawlerHeaders(res, await getTenantCrawlerPolicy(tenantId));

  const rows = await db.select({
    id: catalogItemsTable.id,
    luciferCruzName: catalogItemsTable.luciferCruzName,
    luciferCruzDescription: catalogItemsTable.luciferCruzDescription,
    luciferCruzCategory: catalogItemsTable.luciferCruzCategory,
    luciferCruzImageUrl: catalogItemsTable.luciferCruzImageUrl,
    name: catalogItemsTable.name,
    description: catalogItemsTable.description,
    category: catalogItemsTable.category,
    imageUrl: catalogItemsTable.imageUrl,
    price: catalogItemsTable.price,
    compareAtPrice: catalogItemsTable.compareAtPrice,
    isFeatured: catalogItemsTable.isFeatured,
    metadata: catalogItemsTable.metadata,
    isAvailable: catalogItemsTable.isAvailable,
    wooProductId: catalogItemsTable.wooProductId,
    wooVariationId: catalogItemsTable.wooVariationId,
  }).from(catalogItemsTable).where(and(
    eq(catalogItemsTable.tenantId, tenantId),
    eq(catalogItemsTable.isWooManaged, true),
    eq(catalogItemsTable.merchantProductSource, "woo"),
    isNotNull(catalogItemsTable.wooProductId),
    ne(catalogItemsTable.wooProductId, ""),
  ));

  // The query selects only presentation fields. Routing and inventory data
  // remain server-side even while filtering requires a Woo product identity.
  const visible = collapseWooVariations(rows);
  const categories = [...new Set(visible.map(row => (row.luciferCruzCategory || row.category).trim()).filter(Boolean))].sort();
  let filtered = visible;
  if (query.data.category) filtered = filtered.filter(row => (row.luciferCruzCategory || row.category) === query.data.category);
  if (query.data.search) {
    const search = query.data.search.toLocaleLowerCase();
    filtered = filtered.filter(row => (row.luciferCruzName || row.name).toLocaleLowerCase().includes(search));
  }
  filtered.sort((a, b) => Number(b.isFeatured) - Number(a.isFeatured) || (a.luciferCruzName || a.name).localeCompare(b.luciferCruzName || b.name));
  const { page, limit } = query.data;
  const items = filtered.slice((page - 1) * limit, page * limit).map(row => ({
    id: row.id,
    name: (row.luciferCruzName || row.name).slice(0, 160),
    description: (row.luciferCruzDescription || row.description)?.slice(0, 2000) ?? null,
    category: (row.luciferCruzCategory || row.category).slice(0, 120),
    price: Number(row.price),
    compareAtPrice: row.compareAtPrice == null ? null : Number(row.compareAtPrice),
    imageUrl: safeImageUrl(row.luciferCruzImageUrl || row.imageUrl),
    isFeatured: row.isFeatured === true,
  }));
  res.json(publicPageSchema.parse({ items, total: filtered.length, page, limit, categories }));
});

/**
 * Robots is host scoped.  We intentionally do not emit a tenant directive for
 * an unknown host: the only safe origin-wide response is to block crawling.
 */
router.get("/robots.txt", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const tenantId = host ? await tenantForPublicHost(host) : null;
  if (!tenantId) {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Vary", "Host");
    res.type("text/plain").send("User-agent: *\nDisallow: /\n");
    return;
  }
  const policy = await getTenantCrawlerPolicy(tenantId);
  applyCrawlerHeaders(res, policy);
  const disallow = policy.fullCrawlerRestrictionEnabled || !policy.searchIndexingEnabled;
  const aiTraining = policy.aiTrainingCrawlingEnabled ? "Allow: /" : "Disallow: /";
  const aiSearch = policy.aiSearchCrawlingEnabled ? "Allow: /" : "Disallow: /";
  const sitemap = policy.publicSitemapEnabled ? `Sitemap: ${req.protocol}://${host}/sitemap.xml\n` : "";
  res.type("text/plain").send(`User-agent: *\n${disallow ? "Disallow: /" : "Allow: /"}\n\nUser-agent: GPTBot\n${aiTraining}\n\nUser-agent: Google-Extended\n${aiTraining}\n\nUser-agent: OAI-SearchBot\n${aiSearch}\n${sitemap}`);
});

router.get("/sitemap.xml", async (req, res): Promise<void> => {
  const host = normalizeStorefrontHost(req.headers.host);
  const tenantId = host ? await tenantForPublicHost(host) : null;
  if (!tenantId) return void res.status(404).setHeader("Cache-Control", "private, no-store").end();
  const policy = await getTenantCrawlerPolicy(tenantId);
  applyCrawlerHeaders(res, policy);
  if (!policy.publicSitemapEnabled) return void res.status(404).end();
  const origin = `${req.protocol}://${host}`;
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>`);
});

export default router;
