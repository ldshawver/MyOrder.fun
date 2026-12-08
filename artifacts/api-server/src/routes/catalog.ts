import { Router, type IRouter } from "express";
import { and, eq, asc, isNull, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db, adminSettingsTable, auditLogsTable, catalogItemsTable, inventoryTemplatesTable, inventoryBalancesTable, inventoryLocationsTable, orderItemsTable, ordersTable } from "@workspace/db";
import {
  ListCatalogItemsQueryParams,
  ListCatalogItemsResponse,
  CreateCatalogItemBody,
  GetCatalogItemParams,
  GetCatalogItemResponse,
  UpdateCatalogItemParams,
  UpdateCatalogItemBody,
  UpdateCatalogItemResponse,
  DeleteCatalogItemParams,
  ListCatalogCategoriesResponse,
} from "@workspace/api-zod";
import { requireAuth, loadDbUser, requireDbUser, requireRole, requireCatalogReadAccess, evaluateAccountApproval, normalizeRole, writeAuditLog } from "../lib/auth";
import { requireTenantContext } from "../lib/tenantContext";
import { hasSellableProductSchema, loadSellableProducts } from "../lib/catalogueSellable";
import { resolveEmployeeUnitPrice } from "../lib/employeePricing";
import { resolveEffectiveCatalogUnitPrice } from "../lib/checkoutNormalizer";
import { nonArchivedCatalogRows, publicCatalogEligibility } from "../lib/catalogEligibility";
import { catalogAmountError } from "../lib/catalogPricing";

import { holidayDisplay } from "../lib/holidayDecorations";

import { hasPharmacyCoupon, PHARMACY_COUPON_CODE } from "../lib/pharmacyCoupon";

const router: IRouter = Router();
router.use(requireAuth, loadDbUser, requireDbUser, requireCatalogReadAccess, requireTenantContext);

const listCatalogItemsRequest = ListCatalogItemsQueryParams.extend({
  sort: z.enum(["popular-desc", "popular-asc", "name-asc", "name-desc", "date-desc", "date-asc"]).optional(),
  excludeArchived: z.enum(["true", "false"]).optional().transform(value => value === "true"),
  customerPreview: z.enum(["true", "false"]).optional().transform(value => value === "true"),
});

function customerUnitPrice(row: typeof catalogItemsTable.$inferSelect, employee: boolean): number {
  let retail: number;
  try {
    retail = resolveEffectiveCatalogUnitPrice(row);
  } catch {
    retail = parseFloat(String(row.price));
  }
  return employee ? resolveEmployeeUnitPrice(retail, row.homiePrice, true) : retail;
}

function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] } | undefined)?.rows ?? []);
}

type CatalogMedia = { type: "image" | "video"; src: string; alt?: string | null };
const optionalBlankText = z.preprocess(
  value => value == null || (typeof value === "string" && value.trim() === "") ? undefined : value,
  z.string().trim().optional(),
);
const optionalBlankHttpUrl = z.preprocess(
  value => value == null || (typeof value === "string" && value.trim() === "") ? undefined : value,
  z.string().trim().url().refine(value => value.startsWith("http://") || value.startsWith("https://"), "Expected an HTTP or HTTPS URL").optional(),
);
const nullableBlankHttpUrl = z.preprocess(
  value => value == null || (typeof value === "string" && value.trim() === "") ? null : value,
  z.string().trim().url().refine(value => value.startsWith("http://") || value.startsWith("https://"), "Expected an HTTP or HTTPS URL").nullable().optional(),
);
const safeCatalogFields = {
  merchantImage: nullableBlankHttpUrl,
  merchantCategory: z.string().trim().max(120).nullable().optional(),
  merchantSku: z.string().trim().max(160).nullable().optional(),
};
const adminCatalogListResponse = ListCatalogItemsResponse.extend({
  items: z.array(ListCatalogItemsResponse.shape.items.element.extend({
    merchantImage: z.string().nullable().optional(),
    merchantCategory: z.string().nullable().optional(),
    merchantSku: z.string().nullable().optional(),
  })),
});
const createCatalogItemRequest = CreateCatalogItemBody.extend({
  ...safeCatalogFields,
  description: optionalBlankText,
  sku: optionalBlankText,
  imageUrl: optionalBlankHttpUrl,
  alavontImageUrl: nullableBlankHttpUrl,
  luciferCruzImageUrl: nullableBlankHttpUrl,
  showCatalogueStockIndicator: z.boolean().optional(),
  showOutOfStockBadge: z.boolean().optional(),
  activeSale: z.boolean().optional(),
  commissionEligibility: z.enum(["eligible", "membership", "excluded", "unclassified"]).optional(),
});
const updateCatalogItemRequest = UpdateCatalogItemBody.strict().extend({
  ...safeCatalogFields,
  showCatalogueStockIndicator: z.boolean().optional(),
  showOutOfStockBadge: z.boolean().optional(),
  activeSale: z.boolean().optional(),
  commissionEligibility: z.enum(["eligible", "membership", "excluded", "unclassified"]).optional(),
}).strict();
const catalogDisplayUpdateSchema = z.object({
  displayName: z.string().trim().max(160).nullable().optional(),
  displayDescription: z.string().trim().max(4000).nullable().optional(),
  displayImage: z.string().trim().url().nullable().optional(),
  promoBadges: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  isFeatured: z.boolean().optional(),
  displayCategory: z.string().trim().max(120).nullable().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
  visibleQuantityLabel: z.string().trim().max(80).nullable().optional(),
  catalogSectionLayout: z.enum(["grid", "carousel", "stack"]).optional(),
  isVisible: z.boolean().optional(),
}).strict();


function isArchivedOrSafeDuplicateRow(row: { metadata?: unknown }): boolean {
  const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {};
  return metadata.archived === true || metadata.safeOnlyDuplicate === true || metadata.mergedIntoCatalogItemId != null;
}

export type CatalogLifecycleStatus = "customer_visible" | "unavailable_hidden" | "compliance_hold" | "archived";

/** The admin lifecycle projection is server-owned; UI callers must not infer it from availability. */
export function getCatalogLifecycleStatus(row: { metadata?: unknown; isAvailable?: boolean | null }): CatalogLifecycleStatus {
  const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? row.metadata as Record<string, unknown>
    : {};
  if (isArchivedOrSafeDuplicateRow({ metadata })) return "archived";
  if (metadata.complianceHold === true) return "compliance_hold";
  if (row.isAvailable === false) return "unavailable_hidden";
  return "customer_visible";
}

function activeProductRows<T extends { metadata?: unknown }>(rows: T[]): T[] {
  return rows.filter(row => !isArchivedOrSafeDuplicateRow(row) && !((row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata))
    && (row.metadata as Record<string, unknown>).complianceHold === true));
}

async function archiveSafeDuplicateRows(tenantId: number, actor: { id: number; email: string; role: string } | null, reason = "safe_duplicate_cleanup") {
  const rows = await db.select().from(catalogItemsTable).where(eq(catalogItemsTable.tenantId, tenantId));
  const activeParents = rows.filter(row => !isArchivedOrSafeDuplicateRow(row) && row.isWooManaged !== true && row.isLocalAlavont !== false);
  let merged = 0;
  const archivedIds: number[] = [];

  for (const candidate of rows) {
    if (isArchivedOrSafeDuplicateRow(candidate) || candidate.isWooManaged === true) continue;
    const metadata = candidate.metadata && typeof candidate.metadata === "object" && !Array.isArray(candidate.metadata) ? candidate.metadata as Record<string, unknown> : {};
    const hasAlavontIdentity = Boolean(candidate.alavontName?.trim() || candidate.alavontId?.trim());
    const looksSafeOnly = candidate.isLocalAlavont === false || candidate.merchantBrand === "lucifer_cruz" || (metadata.safeOnly === true) || (!hasAlavontIdentity && Boolean(candidate.luciferCruzName?.trim() || candidate.merchantName?.trim()));
    if (!looksSafeOnly) continue;

    const customerSafeName = (candidate.luciferCruzName || candidate.merchantName || candidate.customerSafeName || candidate.name || "").trim().toLowerCase();
    if (!customerSafeName) continue;
    const parent = activeParents.find(row => row.id !== candidate.id && [row.luciferCruzName, row.merchantName, row.customerSafeName].some(value => value?.trim().toLowerCase() === customerSafeName));
    if (!parent) continue;

    const parentMetadata = parent.metadata && typeof parent.metadata === "object" && !Array.isArray(parent.metadata) ? parent.metadata as Record<string, unknown> : {};
    await db.update(catalogItemsTable).set({
      luciferCruzName: parent.luciferCruzName ?? candidate.luciferCruzName ?? candidate.merchantName ?? candidate.name,
      luciferCruzDescription: parent.luciferCruzDescription ?? candidate.luciferCruzDescription ?? candidate.merchantDescription ?? candidate.description,
      luciferCruzCategory: parent.luciferCruzCategory ?? candidate.luciferCruzCategory ?? candidate.merchantCategory ?? candidate.category,
      luciferCruzImageUrl: parent.luciferCruzImageUrl ?? candidate.luciferCruzImageUrl ?? candidate.merchantImage ?? candidate.imageUrl,
      merchantName: parent.merchantName ?? candidate.merchantName ?? candidate.luciferCruzName,
      merchantDescription: parent.merchantDescription ?? candidate.merchantDescription ?? candidate.luciferCruzDescription,
      merchantCategory: parent.merchantCategory ?? candidate.merchantCategory ?? candidate.luciferCruzCategory,
      merchantImage: parent.merchantImage ?? candidate.merchantImage ?? candidate.luciferCruzImageUrl,
      receiptName: parent.receiptName ?? candidate.receiptName ?? candidate.luciferCruzName ?? candidate.name,
      labelName: parent.labelName ?? candidate.labelName ?? candidate.luciferCruzName ?? candidate.name,
      metadata: { ...parentMetadata, safeDuplicateMergedFrom: [...(Array.isArray(parentMetadata.safeDuplicateMergedFrom) ? parentMetadata.safeDuplicateMergedFrom : []), candidate.id] },
      updatedAt: new Date(),
    }).where(and(eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, parent.id)));

    await db.update(catalogItemsTable).set({
      isAvailable: false,
      alavontInStock: false,
      isLocalAlavont: false,
      metadata: { ...metadata, archived: true, safeOnlyDuplicate: true, mergedIntoCatalogItemId: parent.id, lifecycleReason: reason },
      updatedAt: new Date(),
    }).where(and(eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, candidate.id)));
    archivedIds.push(candidate.id);
    merged++;
  }

  if (actor && merged > 0) {
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "catalog.safe_duplicates_merged", tenantId, resourceType: "catalog_item", metadata: { merged, archivedIds, reason } });
  }
  return { merged, archivedIds };
}

function safeMetadataPatch(current: unknown, patch: Record<string, unknown>) {
  const base = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
  return { ...base, presentation: { ...(base.presentation && typeof base.presentation === "object" && !Array.isArray(base.presentation) ? base.presentation as Record<string, unknown> : {}), ...patch } };
}

/** Lifecycle controls are canonical state, not presentation metadata. */
export function lifecycleMetadataPatch(current: unknown, patch: Record<string, unknown>) {
  const base = current && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
  return { ...base, ...patch };
}

function normalizeMediaGallery(raw: unknown, fallbackImage?: string | null): CatalogMedia[] {
  const gallery = Array.isArray(raw) ? raw : [];
  const normalized = gallery
    .map((entry): CatalogMedia | null => {
      if (typeof entry === "string") {
        const src = entry.trim();
        return src ? { type: "image", src } : null;
      }
      if (!entry || typeof entry !== "object") return null;
      const rec = entry as Record<string, unknown>;
      const src = typeof rec.src === "string" ? rec.src.trim() : "";
      if (!src) return null;
      const type = rec.type === "video" ? "video" : "image";
      return {
        type,
        src,
        alt: typeof rec.alt === "string" ? rec.alt : null,
      };
    })
    .filter((entry): entry is CatalogMedia => !!entry);
  const fallback = fallbackImage?.trim();
  if (fallback && !normalized.some((entry) => entry.src === fallback)) {
    normalized.unshift({ type: "image", src: fallback });
  }
  return normalized;
}

function mapItem(
  i: typeof catalogItemsTable.$inferSelect,
  alavontOnly = false,
  linkedInventoryStock?: number | null,
) {
  // Prefer alavont_image_url for the primary imageUrl; fall back to image_url
  const resolvedImageUrl = i.alavontImageUrl ?? i.imageUrl ?? undefined;
  const resolvedLuciferImageUrl = alavontOnly ? null : (i.luciferCruzImageUrl ?? i.imageUrl ?? null);
  const mediaGallery = normalizeMediaGallery(i.mediaGallery, alavontOnly ? resolvedImageUrl : (resolvedLuciferImageUrl ?? resolvedImageUrl));
  const stockQuantity = linkedInventoryStock !== undefined
    ? linkedInventoryStock
    : (i.stockQuantity != null ? parseFloat(String(i.stockQuantity)) : null);
  const metadata = i.metadata && typeof i.metadata === "object" && !Array.isArray(i.metadata) ? i.metadata as Record<string, unknown> : {};
  const showCatalogueStockIndicator = metadata.showCatalogueStockIndicator !== false;
  const showOutOfStockBadge = metadata.showOutOfStockBadge === true;
  return {
    id: i.id,
    tenantId: i.tenantId,
    name: i.name,
    description: i.description ?? undefined,
    category: i.alavontCategory ?? i.category,
    sku: i.sku ?? undefined,
    price: parseFloat(i.price as string),
    compareAtPrice: i.compareAtPrice != null ? parseFloat(i.compareAtPrice as string) : null,
    // Missing tracked inventory is intentionally unknown, not zero. The API
    // contract represents an unknown optional quantity by omitting the field;
    // the sellable option remains present with inventoryStatus=missing_balance
    // and orderable=false.
    ...(stockQuantity == null || (alavontOnly && !showCatalogueStockIndicator) ? {} : { stockQuantity }),
    showCatalogueStockIndicator,
    showOutOfStockBadge,
    isAvailable: i.isAvailable,
    isTaxable: i.isTaxable,
    commissionEligibility: alavontOnly ? undefined : i.commissionEligibility,
    imageUrl: resolvedImageUrl,
    mediaGallery,
    tags: i.tags ?? [],
    metadata: alavontOnly ? {} : i.metadata,
    lifecycleStatus: alavontOnly ? undefined : getCatalogLifecycleStatus(i),
    isFeatured: i.isFeatured ?? false,
    isSaleFeatured: i.isSaleFeatured ?? false,
    activeSale: metadata.activeSale === true,
    internalName: alavontOnly ? null : (i.internalName ?? null),
    internalDescription: alavontOnly ? null : (i.internalDescription ?? null),
    internalCategory: alavontOnly ? null : (i.internalCategory ?? null),
    supplierName: alavontOnly ? null : (i.supplierName ?? null),
    supplierCategory: alavontOnly ? null : (i.supplierCategory ?? null),
    backendInventoryNotes: alavontOnly ? null : (i.backendInventoryNotes ?? null),
    vendorSku: alavontOnly ? null : (i.vendorSku ?? null),
    sourceInventoryId: alavontOnly ? null : (i.sourceInventoryId ?? null),
    costBasis: alavontOnly ? null : (i.costBasis ? parseFloat(i.costBasis as string) : null),
    inventoryTrackingData: alavontOnly ? {} : (i.inventoryTrackingData ?? {}),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    // Dual-brand fields — LC merchant names suppressed in Alavont-only mode
    alavontName: i.alavontName ?? null,
    alavontDescription: i.alavontDescription ?? null,
    alavontCategory: i.alavontCategory ?? null,
    alavontImageUrl: i.alavontImageUrl ?? null,
    alavontInStock: i.alavontInStock ?? null,
    luciferCruzName: alavontOnly ? null : (i.luciferCruzName ?? null),
    luciferCruzImageUrl: resolvedLuciferImageUrl,
    luciferCruzDescription: alavontOnly ? null : (i.luciferCruzDescription ?? null),
    luciferCruzCategory: alavontOnly ? null : (i.luciferCruzCategory ?? null),
    displayName: i.displayName ?? null,
    displayDescription: i.displayDescription ?? null,
    displayCategory: i.displayCategory ?? null,
    displayImage: i.displayImage ?? null,
    merchantBrandName: alavontOnly ? null : (i.merchantBrandName ?? null),
    marketingCopy: alavontOnly ? null : (i.marketingCopy ?? null),
    customerSafeName: alavontOnly ? null : (i.customerSafeName ?? null),
    customerSafeDescription: alavontOnly ? null : (i.customerSafeDescription ?? null),
    upsellCopy: alavontOnly ? null : (i.upsellCopy ?? null),
    promoBadges: i.promoBadges ?? [],
    regularPrice: i.regularPrice ? parseFloat(i.regularPrice as string) : null,
    homiePrice: i.homiePrice ? parseFloat(i.homiePrice as string) : null,
    parLevel: i.parLevel != null ? parseFloat(String(i.parLevel)) : null,
    moq: i.moq != null ? parseFloat(String(i.moq)) : 0,
    preferredReorderQuantity: i.preferredReorderQuantity != null ? parseFloat(String(i.preferredReorderQuantity)) : 0,
    receiptName: alavontOnly ? null : (i.receiptName ?? null),
    labName: alavontOnly ? null : (i.labName ?? null),
    // Merchant routing fields — suppressed in Alavont-only (storefront) mode
    merchantProcessingMode: alavontOnly ? null : (i.merchantProcessingMode ?? null),
    merchantProductSource: alavontOnly ? null : (i.merchantProductSource ?? null),
    isWooManaged: alavontOnly ? false : (i.isWooManaged ?? false),
    isLocalAlavont: i.isLocalAlavont ?? true,
    wooProductId: alavontOnly ? null : (i.wooProductId ?? null),
    wooVariationId: alavontOnly ? null : (i.wooVariationId ?? null),
  };
}


function isLocalAlavontCatalogRow(row: typeof catalogItemsTable.$inferSelect): boolean {
  const name = String(row.alavontName ?? row.displayName ?? row.name ?? "").trim().toLowerCase();
  return row.isWooManaged !== true && row.isLocalAlavont !== false && !name.startsWith("safe");
}

async function syncCatalogItemToInventoryTemplate(row: typeof catalogItemsTable.$inferSelect): Promise<void> {
  if (!isLocalAlavontCatalogRow(row)) return;

  const itemName = row.alavontName ?? row.displayName ?? row.name;
  const patch = {
    sectionName: row.alavontCategory ?? row.category ?? "Alavont",
    itemName,
    rowType: "item",
    unitType: row.stockUnit ?? row.unitMeasurement ?? "#",
    startingQuantityDefault: "0",
    currentStock: null,
    menuPrice: String(row.price ?? "0"),
    payoutPrice: String(row.price ?? "0"),
    isActive: row.isAvailable !== false,
    catalogItemId: row.id,
    alavontId: row.alavontId ?? row.externalMenuId ?? null,
    deductionQuantityPerSale: "1",
    parLevel: String(row.parLevel ?? "0"),
  };

  const [existing] = await db
    .select()
    .from(inventoryTemplatesTable)
    .where(
      and(
        eq(inventoryTemplatesTable.tenantId, row.tenantId),
        eq(inventoryTemplatesTable.catalogItemId, row.id),
      )
    )
    .limit(1);

  if (existing) {
    await db
      .update(inventoryTemplatesTable)
      .set(patch)
      .where(eq(inventoryTemplatesTable.id, existing.id));
    return;
  }

  const existingTemplates = await db
    .select({ displayOrder: inventoryTemplatesTable.displayOrder })
    .from(inventoryTemplatesTable)
    .where(eq(inventoryTemplatesTable.tenantId, row.tenantId));
  const nextDisplayOrder = existingTemplates.reduce((max, item) => Math.max(max, item.displayOrder ?? 0), 0) + 10;

  await db.insert(inventoryTemplatesTable).values({
    tenantId: row.tenantId,
    displayOrder: nextDisplayOrder,
    ...patch,
  });
}

async function getLinkedInventoryStockByCatalogId(tenantId: number) {
  const balanceRows = await db
    .select({
      productId: inventoryBalancesTable.productId,
      quantity: sql<string>`COALESCE(SUM(${inventoryBalancesTable.quantityOnHand}), 0)`,
    })
    .from(inventoryBalancesTable)
    .innerJoin(
      inventoryLocationsTable,
      and(
        eq(inventoryLocationsTable.tenantId, inventoryBalancesTable.tenantId),
        eq(inventoryLocationsTable.id, inventoryBalancesTable.locationId),
      ),
    )
    .where(and(
      eq(inventoryBalancesTable.tenantId, tenantId),
      eq(inventoryLocationsTable.isActive, true),
      eq(inventoryBalancesTable.inventoryKind, "sellable_catalog"),
      eq(inventoryBalancesTable.isSellable, true),
      isNull(inventoryBalancesTable.quarantinedAt),
    ))
    .groupBy(inventoryBalancesTable.productId);
  const stockByCatalogId = new Map<number, number | null>();
  for (const row of balanceRows) stockByCatalogId.set(row.productId, Math.max(0, Number(row.quantity ?? 0)));

  return stockByCatalogId;
}

async function getShowOutOfStockSetting(tenantId: number): Promise<boolean> {
  const [settings] = await db.select({ showOutOfStock: adminSettingsTable.showOutOfStock })
    .from(adminSettingsTable).where(eq(adminSettingsTable.tenantId, tenantId)).limit(1);
  return settings?.showOutOfStock === true;
}

// GET /api/catalog
router.get("/catalog/holiday-decorations", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await holidayDisplay(req.authorizedTenantId!));
});

router.get("/catalog/coupon", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ coupon: await hasPharmacyCoupon(req.authorizedTenantId!) ? PHARMACY_COUPON_CODE : null });
});

router.get("/catalog", async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const query = listCatalogItemsRequest.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const catalogMode = query.data.mode ?? "alavont";
  const isLuciferMode = catalogMode === "lucifer";
  // Admin users always receive full routing fields (isWooManaged, wooProductId,
  // merchantProcessingMode, luciferCruzName, etc.) regardless of mode — suppression is for
  // storefront/end-customer views only. This prevents catalog edits from accidentally
  // overwriting live routing config with suppressed null/false defaults.
  const actorRole = normalizeRole(actor.role);
  const isAdminActor = (actorRole === "global_admin" || actorRole === "admin")
    && evaluateAccountApproval(req, actor).allowed;
  const isCustomerView = !isAdminActor || query.data.customerPreview;
  const alavontOnly = !isLuciferMode && isCustomerView;

  const tenantId = req.authorizedTenantId!;
  let rows = await db.select().from(catalogItemsTable)
    .where(and(eq(catalogItemsTable.tenantId, tenantId), isCustomerView ? publicCatalogEligibility() : query.data.excludeArchived ? nonArchivedCatalogRows() : undefined))
    .orderBy(asc(catalogItemsTable.name));

  // Eligibility is enforced in SQL before search, counts, and pagination.
  // Admin inventory/history retains restricted records and lifecycleStatus.
  const totalBeforeFilters = rows.length;
  const catalogRows = rows;

  if (query.data.category) {
    const cat = query.data.category;
    rows = rows.filter(r => {
      const lcCat = (r.metadata as Record<string, unknown>)?.luciferCruzCategory;
      return r.luciferCruzCategory === cat || r.alavontCategory === cat || r.category === cat || lcCat === cat;
    });
  }
  if (query.data.search) {
    const s = query.data.search.toLowerCase();
    rows = rows.filter(r =>
      r.name.toLowerCase().includes(s) ||
      (r.description ?? "").toLowerCase().includes(s) ||
      (r.alavontName ?? "").toLowerCase().includes(s) ||
      (r.luciferCruzName ?? "").toLowerCase().includes(s) ||
      (r.labName ?? "").toLowerCase().includes(s)
    );
  }
  const showOutOfStock = await getShowOutOfStockSetting(tenantId);
  if (query.data.available !== undefined) {
    rows = rows.filter(r => r.isAvailable === query.data.available);
  } else if (isCustomerView && !showOutOfStock) {
    // This tenant-wide compatibility setting remains independent from the
    // per-item stock-quantity indicator and from the server's sale gate.
    rows = rows.filter(r => r.alavontInStock !== false);
  }

  const page = query.data.page ?? 1;
  const limit = query.data.limit ?? 20;

  // Lucifer Cruz mode is the ecommerce storefront: only WooCommerce-synced
  // Lucifer Cruz products belong here. Alavont rows may have lucifer_cruz_*
  // mapping fields, but those are checkout/payment conversion fields, not
  // storefront membership.
  if (isLuciferMode) {
    rows = rows.filter(r => r.isWooManaged === true && r.merchantProductSource === "woo" && !!r.wooProductId);
  }

  // Alavont Therapeutics mode is the uploaded/imported vendor menu. It shows
  // local Alavont rows only, even though those rows carry Lucifer Cruz mapped
  // fields used later for merchant processing.
  // Admins see all non-WooCommerce rows (including imported items that may have
  // isLocalAlavont=false/null) so the inventory template dropdown is complete.
  if (!isLuciferMode) {
    if (!isCustomerView) {
      rows = rows.filter(r => r.isWooManaged !== true);
    } else {
      rows = rows.filter(r => r.isLocalAlavont !== false && r.isWooManaged !== true);
    }
  }

  const employeeView = isCustomerView && actor.isCurrentEmployee === true;
  const sellableSchemaPresent = await hasSellableProductSchema();
  const stockByCatalogId = sellableSchemaPresent
    ? new Map<number, number | null>()
    : await getLinkedInventoryStockByCatalogId(tenantId);
  const sellableByCatalogId = new Map<number, Awaited<ReturnType<typeof loadSellableProducts>>[number]>();
  if (sellableSchemaPresent) {
    for (const product of await loadSellableProducts(tenantId, { isCurrentEmployee: employeeView })) {
      for (const option of product.options) {
        sellableByCatalogId.set(option.catalogItemId, product);
        stockByCatalogId.set(option.catalogItemId,
          option.inventoryStatus === "ready" ? Number(option.availableQuantity ?? 0) : null);
      }
    }
  }
  const sort = query.data.sort;
  if (!sort) {
    // Featured remains the default merchandising order.
    rows.sort((a, b) => Number(Boolean(b.isFeatured)) - Number(Boolean(a.isFeatured))
      || a.name.localeCompare(b.name) || a.id - b.id);
  } else {
    const catalogDates = new Map(catalogRows.map(row => [row.id, new Date(row.createdAt ?? 0).getTime()]));
    const soldById = new Map<number, number>();
    if ((sort === "popular-desc" || sort === "popular-asc") && rows.length) {
      const countedIds = new Set(rows.map(row => row.id));
      for (const row of rows) {
        for (const option of sellableByCatalogId.get(row.id)?.options ?? []) {
          if (catalogDates.has(option.catalogItemId)) countedIds.add(option.catalogItemId);
        }
      }
      const sales = await db.select({
        id: orderItemsTable.catalogItemId,
        units: sql<string>`sum(${orderItemsTable.quantity})`,
      }).from(orderItemsTable)
        .innerJoin(ordersTable, eq(ordersTable.id, orderItemsTable.orderId))
        .where(and(
          eq(ordersTable.tenantId, tenantId),
          eq(ordersTable.paymentStatus, "paid"),
          sql`${ordersTable.status} NOT IN ('cancelled', 'refunded', 'voided')`,
          inArray(orderItemsTable.catalogItemId, [...countedIds]),
        ))
        .groupBy(orderItemsTable.catalogItemId);
      for (const sale of sales) soldById.set(sale.id, Number(sale.units));
    }
    const keys = rows.map(row => {
      const product = sellableByCatalogId.get(row.id);
      const optionIds = product
        ? [...new Set(product.options.map(option => option.catalogItemId))].filter(id => catalogDates.has(id))
        : [row.id];
      return {
        row,
        name: product?.name ?? ((isLuciferMode ? row.luciferCruzName : row.alavontName) || row.name),
        units: optionIds.reduce((total, id) => total + (soldById.get(id) ?? 0), 0),
        created: optionIds.reduce((date, id) => Math.min(date, catalogDates.get(id) ?? date), Infinity),
      };
    });
    rows = keys.sort((a, b) => {
      const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
      const tie = byName || a.row.id - b.row.id;
      switch (sort) {
        case "popular-desc": return b.units - a.units || tie;
        case "popular-asc": return a.units - b.units || tie;
        case "name-asc": return tie;
        case "name-desc": return -byName || a.row.id - b.row.id;
        case "date-desc": return b.created - a.created || tie;
        case "date-asc": return a.created - b.created || tie;
      }
    }).map(({ row }) => row);
  }

  const total = rows.length;
  const paged = rows.slice((page - 1) * limit, page * limit);

  req.log.info(
    { catalogMode, customerPreview: isAdminActor && query.data.customerPreview, totalInDb: totalBeforeFilters, afterFilters: total, returned: paged.length,
      category: query.data.category, search: query.data.search },
    "catalog list"
  );

  res.json((isCustomerView ? ListCatalogItemsResponse : adminCatalogListResponse).parse({
    items: paged.map(i => {
      const item = {
        ...mapItem(i, alavontOnly, stockByCatalogId.get(i.id)),
        ...(!isCustomerView ? { merchantImage: i.merchantImage, merchantCategory: i.merchantCategory, merchantSku: i.merchantSku } : {}),
        sellableProduct: sellableByCatalogId.get(i.id),
      };
      if (!isCustomerView) return item;
      return {
        ...item,
        price: customerUnitPrice(i, employeeView),
        homiePrice: null,
      };
    }),
    total,
    page,
    limit,
  }));
});


// GET /api/admin/product-master — Edit Catalog Product Master view.
// Returns exactly the spreadsheet-backed fields plus current per-location balances.
router.get("/admin/product-master", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const [items, locations, balances] = await Promise.all([
    db.select().from(catalogItemsTable).where(and(eq(catalogItemsTable.tenantId, tenantId), sql`coalesce(${catalogItemsTable.isWooManaged}, false) = false`, sql`coalesce((${catalogItemsTable.metadata}->>'archived')::boolean, false) = false`, sql`coalesce((${catalogItemsTable.metadata}->>'safeOnlyDuplicate')::boolean, false) = false`)).orderBy(asc(catalogItemsTable.name)),
    db.select().from(inventoryLocationsTable).where(and(eq(inventoryLocationsTable.tenantId, tenantId), eq(inventoryLocationsTable.isActive, true))),
    db.select().from(inventoryBalancesTable).where(eq(inventoryBalancesTable.tenantId, tenantId)),
  ]);
  const locationNameById = new Map(locations.map(l => [l.id, l.name]));
  const qty = new Map<string, number>();
  for (const b of balances) qty.set(`${b.productId}:${locationNameById.get(b.locationId)}`, parseFloat(String(b.quantityOnHand ?? "0")));
  const rows = items.map(item => ({
    id: item.id,
    lifecycle: {
      active: item.isAvailable !== false,
      unavailable: item.isAvailable === false,
      archived: (item.metadata as Record<string, unknown> | null)?.archived === true,
      complianceHold: (item.metadata as Record<string, unknown> | null)?.complianceHold === true,
      nonSellable: item.isAvailable === false,
    },
    "Regular Price": item.regularPrice != null ? parseFloat(String(item.regularPrice)) : parseFloat(String(item.price ?? "0")),
    "Sale Price": item.compareAtPrice != null ? parseFloat(String(item.compareAtPrice)) : null,
    "Active Sale": item.compareAtPrice != null && String(item.price) === String(item.compareAtPrice),
    "Alavont Category": item.alavontCategory ?? item.category,
    "Alavont Name": item.alavontName ?? item.name,
    "Alavont Image": item.alavontImageUrl ?? item.imageUrl ?? null,
    "Alavont Description": item.alavontDescription ?? item.description ?? null,
    "Alavont SKU": item.alavontId ?? item.sku ?? item.merchantSku ?? null,
    "Safe Category": item.luciferCruzCategory ?? item.merchantCategory ?? null,
    "Safe Name": item.luciferCruzName ?? item.merchantName ?? null,
    "Safe Image": item.luciferCruzImageUrl ?? item.merchantImage ?? null,
    "Safe Description": item.luciferCruzDescription ?? item.merchantDescription ?? null,
    "Box 1 Inventory": qty.get(`${item.id}:Box 1`) ?? qty.get(`${item.id}:CSR Sales Box 1`) ?? 0,
    "Box 2 Inventory": qty.get(`${item.id}:Box 2`) ?? qty.get(`${item.id}:CSR Sales Box 2`) ?? 0,
    "Storefront Inventory": qty.get(`${item.id}:Storefront`) ?? 0,
    "Backstock Inventory": qty.get(`${item.id}:Backstock`) ?? 0,
  }));
  res.json({ rows, locations });
});

type LifecycleChange = { active?: boolean; archived?: boolean; complianceHold?: boolean; reason?: string };
type LifecycleActor = { id: number; email: string | null; role: string; tenantId: number | null; status: string | null; isActive: boolean | null };

/** Shared, tenant-authorized transition for the HTTP route and audited maintenance. */
export async function applyCatalogLifecycleTransition(input: {
  tenantId: number; id: number; actor: LifecycleActor; change: LifecycleChange;
  ipAddress?: string | null; source?: "http" | "delegated_maintenance";
}) {
  const { tenantId, id, actor, change } = input;
  const role = normalizeRole(actor.role);
  if (!["global_admin", "admin", "supervisor"].includes(role) || actor.isActive === false || actor.status === "rejected" || actor.status === "deactivated"
    || (role !== "global_admin" && actor.tenantId !== tenantId)) throw new Error("Unauthorized catalogue lifecycle actor");
  if (change.complianceHold !== undefined && (!change.reason?.trim() || role !== "global_admin")) throw new Error("Compliance hold changes require Global Admin and an audit reason");
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || !Number.isSafeInteger(id) || id <= 0) throw new Error("Explicit tenant and catalogue item IDs are required");
  return db.transaction(async tx => {
    const [existing] = await tx.select().from(catalogItemsTable)
      .where(and(eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, id))).for("update").limit(1);
    if (!existing) return null;
    const currentMetadata = existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? existing.metadata as Record<string, unknown> : {};
    const related = change.complianceHold === undefined ? [{ id, metadata: currentMetadata }] : rows<{ id: number; metadata: unknown }>(await tx.execute(sql`
      SELECT ci.id, ci.metadata FROM catalog_items ci
      WHERE ci.tenant_id = ${tenantId} AND ci.id IN (
        SELECT co.catalog_item_id FROM catalogue_options co
        WHERE co.tenant_id = ${tenantId} AND co.product_id = (
          SELECT co0.product_id FROM catalogue_options co0
          WHERE co0.tenant_id = ${tenantId} AND co0.catalog_item_id = ${id} LIMIT 1
        )
      ) FOR UPDATE
    `)).map(row => ({ id: row.id, metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {} }));
    const relatedRows = related.length ? related : [{ id, metadata: currentMetadata }];
    let item = existing;
    let changed = false;
    for (const relatedRow of relatedRows) {
      const metadata = { ...relatedRow.metadata };
      if (change.archived !== undefined) metadata.archived = change.archived;
      if (change.complianceHold !== undefined) {
        const parentActionId = relatedRow.metadata.complianceProductHoldParentId;
        if (change.complianceHold) {
          if (parentActionId !== id) {
            metadata.complianceProductHoldPrevious = {
              complianceHold: relatedRow.metadata.complianceHold === true,
              complianceReason: relatedRow.metadata.complianceReason ?? null,
              complianceMatchedTerms: relatedRow.metadata.complianceMatchedTerms ?? [],
            };
          }
          metadata.complianceProductHoldParentId = id;
          metadata.complianceHold = true;
          metadata.complianceReason = change.reason ?? relatedRow.metadata.complianceReason ?? null;
          metadata.complianceMatchedTerms = relatedRow.metadata.complianceMatchedTerms ?? [];
        } else if (parentActionId === id) {
          const previous = relatedRow.metadata.complianceProductHoldPrevious && typeof relatedRow.metadata.complianceProductHoldPrevious === "object"
            ? relatedRow.metadata.complianceProductHoldPrevious as Record<string, unknown> : {};
          metadata.complianceHold = previous.complianceHold === true;
          metadata.complianceReason = previous.complianceHold === true ? previous.complianceReason ?? null : null;
          metadata.complianceMatchedTerms = previous.complianceHold === true ? previous.complianceMatchedTerms ?? [] : [];
          delete metadata.complianceProductHoldParentId;
          delete metadata.complianceProductHoldPrevious;
        } else if (relatedRow.id === id) {
          // A legacy/single-item hold can still be released without clearing
          // independent holds on sibling variants.
          metadata.complianceHold = false;
          metadata.complianceReason = null;
          metadata.complianceMatchedTerms = [];
        }
      }
      if (change.reason !== undefined && change.complianceHold === undefined) metadata.lifecycleReason = change.reason;
      const available = change.active ?? (relatedRow.id === id ? existing.isAvailable : undefined);
      const metadataChanged = JSON.stringify(metadata) !== JSON.stringify(relatedRow.metadata);
      if (!metadataChanged && (available === undefined || (relatedRow.id === id && available === existing.isAvailable))) continue;
      changed = true;
      const [updated] = await tx.update(catalogItemsTable).set({
        ...(available !== undefined ? { isAvailable: available } : {}), metadata, updatedAt: new Date(),
      }).where(and(eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, relatedRow.id))).returning();
      if (relatedRow.id === id) item = updated;
    }
    if (!changed) return existing;
    await tx.insert(auditLogsTable).values({
      actorId: actor.id, actorEmail: actor.email ?? "", actorRole: actor.role,
      action: change.complianceHold === true ? "catalog.compliance_hold_placed"
        : change.complianceHold === false ? "catalog.compliance_hold_released" : "catalog.lifecycle_updated",
      tenantId, resourceType: "catalog_item", resourceId: String(id),
      metadata: { ...change, affectedCatalogItemIds: relatedRows.map(row => row.id), previousComplianceHold: currentMetadata.complianceHold === true,
        source: input.source ?? "http" }, ipAddress: input.ipAddress ?? null,
    });
    return item;
  });
}

// PATCH /api/admin/product-master/:id/lifecycle — independent lifecycle state changes.
router.patch("/admin/product-master/:id/lifecycle", requireRole("global_admin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid product id" }); return; }
  const body = z.object({
    active: z.boolean().optional(),
    archived: z.boolean().optional(),
    complianceHold: z.boolean().optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  }).strict().safeParse(req.body);
  if (!body.success || (body.data.active === undefined && body.data.archived === undefined && body.data.complianceHold === undefined)) {
    res.status(400).json({ error: body.success ? "A lifecycle state is required" : body.error.message }); return;
  }
  if (body.data.complianceHold !== undefined && (!body.data.reason || normalizeRole(req.dbUser!.role) !== "global_admin")) {
    res.status(403).json({ error: "Compliance hold changes require Global Admin and an audit reason" }); return;
  }
  const updated = await applyCatalogLifecycleTransition({ tenantId, id, actor: req.dbUser!,
    change: body.data, ipAddress: req.ip, source: "http" });
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }
  res.json({ item: mapItem(updated) });
});

// POST /api/catalog
router.post("/catalog", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const body = createCatalogItemRequest.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const name = body.data.name.trim();
  const category = body.data.category.trim();
  if (!name || !category) {
    res.status(400).json({ error: "Name, category, and a price greater than zero are required" });
    return;
  }
  const amountError = catalogAmountError(body.data);
  if (amountError) {
    res.status(400).json({ error: amountError });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  if (tenantId == null) { res.status(403).json({ error: "Tenant assignment required" }); return; }
  // price is number in the Zod schema but string in the db schema (numeric precision);
  // use double-cast to satisfy drizzle's strict insert overloads
  const { costBasis, showCatalogueStockIndicator, showOutOfStockBadge, activeSale, ...createData } = body.data;
  const [row] = await db.insert(catalogItemsTable).values({
    ...(createData as unknown as Partial<typeof catalogItemsTable.$inferInsert>),
    tenantId,
    name,
    category,
    alavontName: body.data.alavontName ?? name,
    alavontDescription: body.data.alavontDescription ?? body.data.description ?? null,
    alavontCategory: body.data.alavontCategory ?? body.data.category,
    alavontImageUrl: body.data.alavontImageUrl ?? body.data.imageUrl ?? null,
    alavontInStock: body.data.alavontInStock ?? body.data.isAvailable ?? true,
    merchantProcessingMode: body.data.merchantProcessingMode ?? "mapped_lucifer",
    merchantProductSource: body.data.merchantProductSource ?? "local_mapped",
    isWooManaged: body.data.isWooManaged ?? false,
    isLocalAlavont: true,
    merchantBrand: "alavont",
    price: String(body.data.price),
    compareAtPrice: body.data.compareAtPrice != null ? String(body.data.compareAtPrice) : undefined,
    costBasis: costBasis != null ? String(costBasis) : undefined,
    isAvailable: body.data.isAvailable ?? true,
    metadata: {
      showCatalogueStockIndicator: showCatalogueStockIndicator ?? true,
      ...(showOutOfStockBadge === undefined ? {} : { showOutOfStockBadge }),
      ...(activeSale === undefined ? {} : { activeSale }),
    },
    stockQuantity: "0",
    inventoryAmount: "0",
  } as unknown as typeof catalogItemsTable.$inferInsert).returning();
  await syncCatalogItemToInventoryTemplate(row);
  res.status(201).json(mapItem(row));
});

// GET /api/catalog/categories
router.get("/catalog/categories", async (req, res): Promise<void> => {
  const mode = req.query.mode === "lucifer" ? "lucifer" : "alavont";
  const tenantId = req.authorizedTenantId!;
  const role = normalizeRole(req.dbUser?.role);
  const isAdminActor = (role === "global_admin" || role === "admin")
    && evaluateAccountApproval(req, req.dbUser).allowed;
  const isCustomerView = !isAdminActor || req.query.customerPreview === "true";
  const rows = await db
    .select({
      alavontCategory: catalogItemsTable.alavontCategory,
      luciferCruzCategory: catalogItemsTable.luciferCruzCategory,
      category: catalogItemsTable.category,
      isWooManaged: catalogItemsTable.isWooManaged,
      isLocalAlavont: catalogItemsTable.isLocalAlavont,
      merchantProductSource: catalogItemsTable.merchantProductSource,
      wooProductId: catalogItemsTable.wooProductId,
      metadata: catalogItemsTable.metadata,
      alavontInStock: catalogItemsTable.alavontInStock,
    })
    .from(catalogItemsTable)
    .where(and(eq(catalogItemsTable.tenantId, tenantId), isCustomerView ? publicCatalogEligibility() : undefined));

  const showOutOfStock = isCustomerView ? await getShowOutOfStockSetting(tenantId) : true;

  const seen = new Set<string>();
  const categories: string[] = [];
  for (const r of activeProductRows(rows)) {
    if (!showOutOfStock && r.alavontInStock === false) continue;
    if (mode === "lucifer") {
      if (r.isWooManaged !== true || r.merchantProductSource !== "woo" || !r.wooProductId) continue;
    } else if (r.isLocalAlavont === false || r.isWooManaged === true) {
      continue;
    }

    const cat = mode === "lucifer"
      ? (r.luciferCruzCategory || r.category)
      : (r.alavontCategory || r.category);
    if (cat && !seen.has(cat)) {
      seen.add(cat);
      categories.push(cat);
    }
  }
  categories.sort();
  res.json(ListCatalogCategoriesResponse.parse({ categories }));
});


// PATCH /api/catalog/:id/display - presentation-only visual editor fields.
router.patch("/catalog/:id/display", requireRole("global_admin", "admin", "tenant_admin"), async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid catalog item id" });
    return;
  }
  const body = catalogDisplayUpdateSchema.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const [existing] = await db.select().from(catalogItemsTable).where(and(eq(catalogItemsTable.tenantId, req.authorizedTenantId!), eq(catalogItemsTable.id, id))).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (normalizeRole(req.dbUser?.role) !== "global_admin" && req.dbUser?.tenantId && existing.tenantId !== req.dbUser.tenantId) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const presentationPatch: Record<string, unknown> = {};
  if (body.data.sortOrder !== undefined) presentationPatch.sortOrder = body.data.sortOrder;
  if (body.data.visibleQuantityLabel !== undefined) presentationPatch.visibleQuantityLabel = body.data.visibleQuantityLabel;
  if (body.data.catalogSectionLayout !== undefined) presentationPatch.catalogSectionLayout = body.data.catalogSectionLayout;
  if (body.data.isVisible !== undefined) presentationPatch.isVisible = body.data.isVisible;
  const [updated] = await db.update(catalogItemsTable).set({
    displayName: body.data.displayName,
    displayDescription: body.data.displayDescription,
    displayImage: body.data.displayImage,
    promoBadges: body.data.promoBadges,
    isFeatured: body.data.isFeatured,
    displayCategory: body.data.displayCategory,
    metadata: Object.keys(presentationPatch).length ? safeMetadataPatch(existing.metadata, presentationPatch) : existing.metadata,
    updatedAt: new Date(),
  }).where(and(eq(catalogItemsTable.tenantId, req.authorizedTenantId!), eq(catalogItemsTable.id, id))).returning();
  if (req.dbUser) {
    void writeAuditLog({ actorId: req.dbUser.id, actorEmail: req.dbUser.email, actorRole: req.dbUser.role, action: "catalog.display_updated", tenantId: existing.tenantId, resourceType: "catalog_item", resourceId: String(id), ipAddress: req.ip });
  }
  res.json({ item: mapItem(updated ?? existing) });
});

// GET /api/catalog/:id
router.get("/catalog/:id", async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = GetCatalogItemParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const tenantId = req.authorizedTenantId!;
  const actorRole = normalizeRole(req.dbUser?.role);
  const alavontOnly = !((actorRole === "global_admin" || actorRole === "admin")
    && evaluateAccountApproval(req, req.dbUser).allowed);
  const [row] = await db.select().from(catalogItemsTable).where(and(
    eq(catalogItemsTable.tenantId, tenantId), eq(catalogItemsTable.id, params.data.id),
    alavontOnly ? publicCatalogEligibility() : undefined,
  )).limit(1);
  if (!row) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (alavontOnly) {
    if (row.isWooManaged === true || row.isLocalAlavont === false) {
      res.status(404).json({ error: "Not found" });
      return;
    }
  }
  const mapped = mapItem(row, alavontOnly);
  const employeeView = alavontOnly && req.dbUser?.isCurrentEmployee === true;
  res.json(GetCatalogItemResponse.parse({
    ...mapped,
    price: alavontOnly ? customerUnitPrice(row, employeeView) : mapped.price,
    homiePrice: alavontOnly ? null : mapped.homiePrice,
  }));
});

// PATCH /api/catalog/:id
router.patch("/catalog/:id", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = UpdateCatalogItemParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  // Keep the generated field allow-list, and reject rather than silently strip
  // unexpected client input.  This protects catalogue updates from mass
  // assignment while preserving the intentionally supported edit fields.
  const body = updateCatalogItemRequest.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const houseTenantId = req.authorizedTenantId!;
  const [existing] = await db.select().from(catalogItemsTable)
    .where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id)))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  // Compute merged state for conditional validation.
  // When null is sent for LC/Woo fields (common from Alavont-mode UI which suppresses them),
  // fall back to the existing DB value so validation doesn't reject standard catalog edits.
  const mergedIsWoo = body.data.isWooManaged ?? existing.isWooManaged;
  const mergedWooProductId = (body.data.wooProductId != null) ? body.data.wooProductId : existing.wooProductId;

  // Do not block ordinary catalog edits just because a legacy/imported row is
  // missing its Lucifer Cruz mapped name. The checkout normalizer still enforces
  // merchant-safe conversion before payment; admins must be able to repair the
  // customer-facing name/category/image/description/price first.
  if (mergedIsWoo && !mergedWooProductId) {
    res.status(400).json({
      error: "isWooManaged=true requires a wooProductId. Set the WooCommerce product ID before enabling Woo-managed mode.",
    });
    return;
  }

  const { price, compareAtPrice, stockQuantity, regularPrice, homiePrice, costBasis, parLevel, moq, preferredReorderQuantity, showCatalogueStockIndicator, showOutOfStockBadge, activeSale, ...restBodyData } = body.data;
  const amountError = catalogAmountError({ price, compareAtPrice, regularPrice, homiePrice, costBasis });
  if (amountError) {
    res.status(400).json({ error: amountError });
    return;
  }
  if (stockQuantity !== undefined) {
    res.status(409).json({ error: "inventory_balances mutation forbidden outside bootstrap-inventory, importer, and checkout deduction", use: "/api/admin/bootstrap-inventory" });
    return;
  }
  const updateData: Partial<typeof catalogItemsTable.$inferInsert> = restBodyData as Partial<typeof catalogItemsTable.$inferInsert>;
  if (showCatalogueStockIndicator !== undefined || showOutOfStockBadge !== undefined || activeSale !== undefined) {
    const metadata = existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata) ? existing.metadata as Record<string, unknown> : {};
    updateData.metadata = {
      ...metadata,
      ...(showCatalogueStockIndicator === undefined ? {} : { showCatalogueStockIndicator }),
      ...(showOutOfStockBadge === undefined ? {} : { showOutOfStockBadge }),
      ...(activeSale === undefined ? {} : { activeSale }),
    };
  }
  if (price !== undefined) updateData.price = String(price);
  if (compareAtPrice !== undefined) updateData.compareAtPrice = compareAtPrice != null ? String(compareAtPrice) : null;
  if (regularPrice !== undefined) updateData.regularPrice = regularPrice != null ? String(regularPrice) : null;
  if (homiePrice !== undefined) updateData.homiePrice = homiePrice != null ? String(homiePrice) : null;
  if (costBasis !== undefined) updateData.costBasis = costBasis != null ? String(costBasis) : null;
  if (parLevel !== undefined) updateData.parLevel = parLevel === null ? null : String(parLevel);
  if (moq !== undefined) updateData.moq = String(moq);
  if (preferredReorderQuantity !== undefined) updateData.preferredReorderQuantity = String(preferredReorderQuantity);
  // Protect LC/Woo routing fields from null/false-overwrite.
  // Null values in the body (from Alavont-mode UI suppression) must not erase existing data.
  // isWooManaged: false must not downgrade a Woo-managed item without explicit intent.
  if (body.data.luciferCruzName === null && existing.luciferCruzName) delete updateData.luciferCruzName;
  if (body.data.luciferCruzImageUrl === null && existing.luciferCruzImageUrl) delete updateData.luciferCruzImageUrl;
  if (body.data.luciferCruzDescription === null && existing.luciferCruzDescription) delete updateData.luciferCruzDescription;
  if (body.data.luciferCruzCategory === null && existing.luciferCruzCategory) delete updateData.luciferCruzCategory;
  if (body.data.wooProductId === null && existing.wooProductId) delete updateData.wooProductId;
  if (body.data.wooVariationId === null && existing.wooVariationId) delete updateData.wooVariationId;
  if (body.data.merchantProcessingMode === null && existing.merchantProcessingMode) delete updateData.merchantProcessingMode;
  if (body.data.merchantProductSource === null && existing.merchantProductSource) delete updateData.merchantProductSource;
  // Prevent accidental isWooManaged downgrade: false in body when existing is true
  // requires an explicit merchantProcessingMode change in the same request to signal intent.
  if (body.data.isWooManaged === false && existing.isWooManaged === true) {
    if (!body.data.merchantProcessingMode || body.data.merchantProcessingMode === existing.merchantProcessingMode) {
      res.status(400).json({
        error: "Cannot disable isWooManaged without explicitly setting a new merchantProcessingMode. Provide both fields together to change routing mode.",
      });
      return;
    }
  }
  const [updated] = await db.update(catalogItemsTable)
    .set(updateData)
    .where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id)))
    .returning();
  const [fresh] = await db.select().from(catalogItemsTable)
    .where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id)))
    .limit(1);
  await syncCatalogItemToInventoryTemplate(fresh ?? updated);
  res.json(UpdateCatalogItemResponse.parse(mapItem(fresh ?? updated)));
});

// DELETE /api/catalog/:id
router.delete("/catalog/:id", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = DeleteCatalogItemParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const houseTenantId = req.authorizedTenantId!;
  const [existing] = await db.select().from(catalogItemsTable)
    .where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id)))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const [orderUse] = await db.select({ id: orderItemsTable.id }).from(orderItemsTable).where(eq(orderItemsTable.catalogItemId, params.data.id)).limit(1);
  const [balanceUse] = await db.select({ id: inventoryBalancesTable.id }).from(inventoryBalancesTable).where(and(eq(inventoryBalancesTable.tenantId, houseTenantId), eq(inventoryBalancesTable.productId, params.data.id))).limit(1);
  const [templateUse] = await db.select({ id: inventoryTemplatesTable.id }).from(inventoryTemplatesTable).where(and(eq(inventoryTemplatesTable.tenantId, houseTenantId), eq(inventoryTemplatesTable.catalogItemId, params.data.id))).limit(1);
  if (orderUse || balanceUse || templateUse) {
    const metadata = existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata) ? existing.metadata as Record<string, unknown> : {};
    const [updated] = await db.update(catalogItemsTable).set({
      isAvailable: false,
      alavontInStock: false,
      metadata: { ...metadata, archived: true, lifecycleReason: "admin_delete_archive", archivedAt: new Date().toISOString() },
      updatedAt: new Date(),
    }).where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id))).returning();
    await writeAuditLog({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email, actorRole: req.dbUser!.role, action: "catalog.archived", tenantId: houseTenantId, resourceType: "catalog_item", resourceId: String(params.data.id), metadata: { reason: "delete_requested_with_history", hadOrderHistory: !!orderUse, hadInventory: !!balanceUse, hadTemplate: !!templateUse }, ipAddress: req.ip });
    res.json({ ok: true, mode: "archived", item: mapItem(updated ?? existing) });
    return;
  }
  await db.delete(catalogItemsTable).where(and(eq(catalogItemsTable.tenantId, houseTenantId), eq(catalogItemsTable.id, params.data.id)));
  await writeAuditLog({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email, actorRole: req.dbUser!.role, action: "catalog.deleted", tenantId: houseTenantId, resourceType: "catalog_item", resourceId: String(params.data.id), metadata: { reason: "delete_requested_no_history" }, ipAddress: req.ip });
  res.json({ ok: true, mode: "deleted", id: params.data.id });
});

router.post("/admin/product-master/cleanup-safe-duplicates", requireRole("global_admin", "admin"), async (req, res): Promise<void> => {
  const tenantId = req.authorizedTenantId!;
  const result = await archiveSafeDuplicateRows(tenantId, req.dbUser ? { id: req.dbUser.id, email: req.dbUser.email ?? "", role: req.dbUser.role } : null);
  res.json({ ok: true, ...result });
});

// ─── GET /api/admin/settings/diagnostics/catalog ────────────────────────────
// Returns a full diagnostic breakdown of catalog items and why some may be hidden.
router.get(
  "/admin/settings/diagnostics/catalog",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const tenantId = req.authorizedTenantId!;
    const allRows = await db.select().from(catalogItemsTable)
      .where(eq(catalogItemsTable.tenantId, tenantId))
      .orderBy(asc(catalogItemsTable.id));

    const analyzed = allRows.map(r => {
      const hasAlavontName = !!r.alavontName?.trim();
      const hasLCName = !!r.luciferCruzName?.trim();
      const hasLabName = !!r.labName?.trim();
      const hasPrice = !!(r.regularPrice || r.price);
      const hasCategory = !!(r.alavontCategory?.trim() || r.category?.trim());
      const hasImage = !!(r.alavontImageUrl || r.imageUrl);

      const missingFields: string[] = [];
      if (!hasAlavontName) missingFields.push("alavont_name");
      if (!hasLCName) missingFields.push("lucifer_cruz_name");
      if (!hasLabName) missingFields.push("lab_name");
      if (!hasPrice) missingFields.push("regular_price");
      if (!hasCategory) missingFields.push("alavont_category");

      const filteredBecause: string[] = [];
      if (!hasAlavontName) filteredBecause.push("missing alavont_name → hidden from Alavont catalog display");
      if (!hasLCName) filteredBecause.push("missing lucifer_cruz_name → hidden from Lucifer Cruz tab");
      if (r.isAvailable === false) filteredBecause.push("is_available=false");
      if (r.alavontInStock === false) filteredBecause.push("alavont_in_stock=false");

      return {
        id: r.id,
        tenantId: r.tenantId,
        name: r.name,
        alavontName: r.alavontName,
        alavontId: r.alavontId,
        regularPrice: r.regularPrice ? parseFloat(r.regularPrice as string) : null,
        alavontCategory: r.alavontCategory ?? r.category,
        alavontInStock: r.alavontInStock,
        luciferCruzName: r.luciferCruzName,
        luciferCruzCategory: r.luciferCruzCategory ?? (r.metadata as Record<string, unknown>)?.luciferCruzCategory ?? null,
        merchantProcessingMode: r.merchantProcessingMode ?? null,
        merchantProductSource: r.merchantProductSource ?? null,
        isWooManaged: r.isWooManaged,
        isLocalAlavont: r.isLocalAlavont,
        wooProductId: r.wooProductId ?? null,
        labName: r.labName,
        isAvailable: r.isAvailable,
        hasImage,
        alavontImageUrl: r.alavontImageUrl,
        imageUrl: r.imageUrl,
        missingFields,
        filteredBecause,
        visibleAlavont: hasAlavontName && r.isAvailable !== false,
        visibleLC: hasLCName && r.isAvailable !== false,
      };
    });

    const summary = {
      totalRows: allRows.length,
      visibleAlavont: analyzed.filter(r => r.visibleAlavont).length,
      visibleLC: analyzed.filter(r => r.visibleLC).length,
      hiddenUnavailable: analyzed.filter(r => r.isAvailable === false).length,
      hiddenMissingAlavontName: analyzed.filter(r => !r.alavontName?.trim()).length,
      hiddenMissingLCName: analyzed.filter(r => !r.luciferCruzName?.trim()).length,
      missingPrice: analyzed.filter(r => r.regularPrice === null).length,
      missingLabName: analyzed.filter(r => !r.labName?.trim()).length,
      missingImage: analyzed.filter(r => !r.hasImage).length,
      missingRequiredFields: analyzed.filter(r => r.missingFields.length > 0).length,
      categoryCounts: Object.entries(
        analyzed.reduce((acc, r) => {
          const cat = r.alavontCategory || "Uncategorized";
          acc[cat] = (acc[cat] || 0) + 1;
          return acc;
        }, {} as Record<string, number>)
      ).map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
    };

    req.log.info({ total: allRows.length, visibleAlavont: summary.visibleAlavont, visibleLC: summary.visibleLC }, "catalog diagnostics");

    res.json({ summary, items: analyzed });
  }
);

router.get("/admin/catalog/debug", requireRole("global_admin", "admin"), async (_req, res): Promise<void> => {
  res.status(404).json({ error: "Catalog Debug has moved to Admin Settings → Diagnostics" });
});

// ─── POST /api/admin/checkout/normalize-preview ───────────────────────────────
// Admin-only: Preview normalized cart from raw catalog item IDs
router.post(
  "/admin/checkout/normalize-preview",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    try {
      const { normalizeCheckoutCart } = await import("../lib/checkoutNormalizer");
      const { items } = req.body as { items?: Array<{ catalogItemId: number; quantity: number }> };
      if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: "items array required" });
        return;
      }
      const normalized = await normalizeCheckoutCart(items, undefined, true, req.authorizedTenantId!);
      res.json({ normalized });
    } catch (err) {
      res.status(400).json({ error: (err as Error)?.message ?? "Normalization failed" });
    }
  }
);

// ─── POST /api/admin/checkout/merchant-payload-preview ────────────────────────
// Admin-only: Preview the merchant payload that would be sent to the processor
router.post(
  "/admin/checkout/merchant-payload-preview",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    try {
      const { normalizeCheckoutCart, buildMerchantPayloadLines } = await import("../lib/checkoutNormalizer");
      const { getOrCreateSettings } = await import("./settings");
      const { items } = req.body as { items?: Array<{ catalogItemId: number; quantity: number }> };
      if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: "items array required" });
        return;
      }
      const settings = await getOrCreateSettings({ tenantId: req.authorizedTenantId! });
      const normalized = await normalizeCheckoutCart(items, undefined, true, req.authorizedTenantId!);
      const merchantLines = buildMerchantPayloadLines(normalized, settings.merchantImageEnabled);

      const alavontNamesInPayload = merchantLines.filter(l =>
        normalized.some(n => n.receipt_alavont_name === l.name && n.receipt_alavont_name !== n.receipt_lucifer_name)
      );

      res.json({
        merchant_lines: merchantLines,
        alavont_name_leak_detected: alavontNamesInPayload.length > 0,
        alavont_name_leaks: alavontNamesInPayload.map(l => l.name),
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error)?.message ?? "Preview failed" });
    }
  }
);

// ─── GET /api/admin/receipts/preview ─────────────────────────────────────────
// Admin-only: Preview a rendered receipt in a specific name mode.
// Returns the actual receipt text output (plain-text, 80-column formatted)
// so operators can see exactly what prints in each mode.
router.get(
  "/admin/receipts/preview",
  requireRole("global_admin", "admin"),
  async (req, res): Promise<void> => {
    const mode = (req.query.mode as string) ?? "lucifer_only";
    if (!["alavont_only", "lucifer_only", "both"].includes(mode)) {
      res.status(400).json({ error: "mode must be alavont_only, lucifer_only, or both" });
      return;
    }
    const typedMode = mode as "alavont_only" | "lucifer_only" | "both";

    const { renderCustomerReceipt } = await import("../lib/receiptRenderer");

    // Sample order with dual-brand items covering both local_mapped and woo sources
    const sampleOrder = {
      id: 0,
      orderNumber: "PREVIEW-001",
      customerName: "Preview Customer",
      fulfillmentType: "Pickup",
      paymentStatus: "paid",
      subtotal: 79.98,
      tax: 6.40,
      total: 86.38,
      createdAt: new Date().toISOString(),
      receiptLineNameMode: typedMode,
      dualBrandName: "Tenant / Supplier",
      footerMessage: "Thank you for your order!",
      showDiscreetNotice: false,
      showOperatorName: true,
      operatorName: "Preview Operator",
      items: [
        {
          quantity: 2,
          name: "Sample Tenant Product",
          alavontName: "Sample Tenant Product",
          luciferCruzName: "Sample Supplier Product",
          unitPrice: 29.99,
          totalPrice: 59.98,
        },
        {
          quantity: 1,
          name: "Imported Tenant Name",
          alavontName: "Imported Tenant Name",
          luciferCruzName: "Imported Supplier Name",
          unitPrice: 19.99,
          totalPrice: 19.99,
        },
      ],
    };

    const rendered = renderCustomerReceipt(sampleOrder);

    res.json({
      mode: typedMode,
      rendered_receipt: rendered,
      description: `Receipt preview in '${typedMode}' mode — this is the exact text sent to the printer`,
    });
  }
);

export default router;
