import { z } from "zod";
import { db, catalogItemsTable, taxConfigurationsTable } from "@workspace/db";
import { isCatalogItemForSale, isCatalogItemLifecycleEligible } from "./catalogEligibility";
import { and, eq, gte, isNull, lte, or } from "drizzle-orm";
import { logger } from "./logger";
import { dollarsToCents } from "./tenderTax";
import { EMPLOYEE_PERCENT_OFF, resolveEmployeeUnitPrice } from "./employeePricing";

// ─── Strict input contract ─────────────────────────────────────────────────────
// Lines coming in over the wire MUST contain only catalogItemId + quantity.
// Any additional field (unitPrice, total, sku, merchantName, etc.) is rejected
// so a malicious or buggy client cannot influence pricing or merchant routing.
export const CartLineInput = z
  .object({
    catalogItemId: z.number().int().positive(),
    quantity: z.number().int().positive(),
  })
  .strict();

export type CartLineInputType = z.infer<typeof CartLineInput>;

const CartInputSchema = z.array(CartLineInput).min(1);

export interface NormalizedCartLine {
  /** Original catalog_items.id; safe display fields never change inventory identity. */
  original_catalog_item_id: number;
  catalog_item_id: number;
  source_type: "local_mapped" | "woo";
  is_local_alavont?: boolean;
  // Discriminator from `catalog_items.merchant_brand`. Alavont lines are
  // re-written to a Lucifer Cruz merchant line by this function before they
  // ever reach the payment processor.
  merchant_brand: "alavont" | "lucifer_cruz";
  catalog_display_name: string;
  merchant_name: string;
  merchant_sku: string | null;
  display_name: string;
  display_description: string;
  display_category: string;
  display_image: string | null;
  merchant_brand_name: string;
  marketing_copy: string;
  customer_safe_name: string;
  customer_safe_description: string;
  customer_safe_category: string;
  customer_safe_image: string | null;
  upsell_copy: string | null;
  promo_badges: string[];
  receipt_alavont_name: string;
  receipt_lucifer_name: string;
  merchant_image_url: string | null;
  unit_price: number;
  receiptPricing?: { saleUnitCents: number | null; employeeDiscountCents: number; employeeDiscountPercent: number | null };
  quantity: number;
  line_subtotal: number;
  is_taxable: boolean;
  alavont_id: string | null;
  woo_product_id: string | null;
  woo_variation_id: string | null;
  lab_name: string | null;
  receipt_name: string | null;
  label_name: string | null;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export interface CheckoutTotals {
  subtotal: number;
  taxableSubtotal: number;
  nonTaxableSubtotal: number;
  tax: number;
  total: number;
  taxRate: number;
  taxMode: "added" | "included";
  taxJurisdiction: string;
  taxConfigurationId: number;
}

export function computeBaseCheckoutTotals(lines: NormalizedCartLine[]): CheckoutTotals {
  let subtotalCents = 0;
  let taxableCents = 0;
  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) throw new Error("Invalid checkout quantity");
    const lineCents = dollarsToCents(line.unit_price) * line.quantity;
    if (!Number.isSafeInteger(lineCents) || !Number.isSafeInteger(subtotalCents + lineCents)) throw new Error("Checkout total exceeds safe cent range");
    subtotalCents += lineCents;
    if (line.is_taxable !== false) taxableCents += lineCents;
  }
  return { subtotal: subtotalCents / 100, taxableSubtotal: taxableCents / 100, nonTaxableSubtotal: (subtotalCents - taxableCents) / 100, tax: 0, total: subtotalCents / 100, taxRate: 0, taxMode: "added", taxJurisdiction: "PENDING_TENDER", taxConfigurationId: -1 };
}

export class TaxConfigurationError extends Error {
  status = 422;
  constructor(message: string) { super(message); this.name = "TaxConfigurationError"; }
}

export async function getCheckoutTaxSettings(tenantId?: number, locationId?: number, at = new Date()): Promise<{ taxMode: "added"; taxRate: number; taxJurisdiction: string; taxConfigurationId: number }> {
  if (!tenantId) throw new TaxConfigurationError("Tenant tax configuration is required");
  const day = at.toISOString().slice(0, 10);
  const locationRows = locationId ? await db.select().from(taxConfigurationsTable).where(and(
    eq(taxConfigurationsTable.tenantId, tenantId),
    eq(taxConfigurationsTable.locationId, locationId),
    lte(taxConfigurationsTable.effectiveFrom, day),
    or(isNull(taxConfigurationsTable.effectiveUntil), gte(taxConfigurationsTable.effectiveUntil, day)),
  )) : [];
  const rows = locationRows.length > 0 ? locationRows : await db.select().from(taxConfigurationsTable).where(and(
    eq(taxConfigurationsTable.tenantId, tenantId),
    isNull(taxConfigurationsTable.locationId),
    eq(taxConfigurationsTable.sourcingRule, "tenant"),
    lte(taxConfigurationsTable.effectiveFrom, day),
    or(isNull(taxConfigurationsTable.effectiveUntil), gte(taxConfigurationsTable.effectiveUntil, day)),
  ));
  if (rows.length === 0) throw new TaxConfigurationError("No effective sales-tax configuration exists for this transaction location");
  if (rows.length !== 1) throw new TaxConfigurationError("Sales-tax configuration is contradictory for this transaction location and date");
  const rate = Number(rows[0].rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1 || !rows[0].jurisdiction.trim()) throw new TaxConfigurationError("Sales-tax configuration is invalid");
  return { taxMode: "added", taxRate: rate, taxJurisdiction: rows[0].jurisdiction, taxConfigurationId: rows[0].id };
}

// Thrown when an Alavont catalog item has no resolvable Lucifer Cruz merchant
// mapping. Carries the offending catalogItemId so the route layer can shape
// the spec'd 422 JSON response and write the audit row.
export class CheckoutMappingError extends Error {
  public readonly catalogItemId: number;
  public readonly reason: string;
  public readonly missingSafeFields?: string[];
  constructor(catalogItemId: number, reason: string, message?: string, missingSafeFields?: string[]) {
    super(message ?? `Catalog item ${catalogItemId} cannot be mapped to a supplier merchant line: ${reason}`);
    this.name = "CheckoutMappingError";
    this.catalogItemId = catalogItemId;
    this.reason = reason;
    this.missingSafeFields = missingSafeFields;
  }
}

function missingSafeFieldNames(fields: {
  customer_safe_name: string | null;
  customer_safe_description: string | null;
  customer_safe_category: string | null;
}): string[] {
  return Object.entries(fields)
    .filter(([, value]) => !value?.trim())
    .map(([field]) => field);
}

function inferMerchantBrand(ci: typeof catalogItemsTable.$inferSelect): "alavont" | "lucifer_cruz" {
  // Persisted column is the source of truth. Fall back to historical flags
  // for rows that pre-date the merchant_brand column.
  const persisted = (ci as { merchantBrand?: string | null }).merchantBrand;
  if (persisted === "alavont" || persisted === "lucifer_cruz") return persisted;
  return ci.isWooManaged ? "lucifer_cruz" : "alavont";
}

function looksLikeAlavontSku(value: string | null | undefined, alavontId?: string | null): boolean {
  const sku = value?.trim();
  if (!sku) return false;
  return (alavontId?.trim() ? sku === alavontId.trim() : false) || /^(?:ALV|ALAVONT)[-_]/i.test(sku);
}

function generatedSafeMerchantSku(catalogItemId: number): string {
  return `LC-${catalogItemId}`;
}

/**
 * An explicit activeSale setting takes precedence. Older catalogue entries
 * can use their Sale flag when a sale price was also configured.
 */
export function resolveEffectiveCatalogUnitPrice(input: {
  price: string | number;
  regularPrice?: string | number | null;
  compareAtPrice?: string | number | null;
  metadata?: unknown;
  isSaleFeatured?: boolean | null;
}): number {
  const regular = input.regularPrice == null || String(input.regularPrice).trim() === ""
    ? input.price
    : input.regularPrice;
  const regularCents = dollarsToCents(regular);
  const activeSale = input.metadata != null
    && typeof input.metadata === "object"
    && !Array.isArray(input.metadata)
    ? (input.metadata as Record<string, unknown>).activeSale
    : undefined;

  const hasSalePrice = input.compareAtPrice != null && String(input.compareAtPrice).trim() !== "";
  if (activeSale !== true && !(activeSale === undefined && input.isSaleFeatured === true && hasSalePrice)) return regularCents / 100;
  if (!hasSalePrice) {
    throw new Error("Active sale requires a sale price");
  }
  const saleCents = dollarsToCents(input.compareAtPrice!);
  if (saleCents > regularCents) throw new Error("Sale price cannot exceed regular price");
  return saleCents / 100;
}

export async function normalizeCheckoutCart(
  rawLines: CartLineInputType[],
  receiptMode?: string,
  _strictMode = true,
  tenantId?: number,
  requireCompleteSafeFields = false,
  employeePricing?: { isCurrentEmployee?: boolean },
): Promise<NormalizedCartLine[]> {
  if (tenantId == null || !Number.isSafeInteger(tenantId) || tenantId <= 0) throw new Error("Explicit tenant context is required");
  const parsed = CartInputSchema.safeParse(rawLines);
  if (!parsed.success) {
    throw new Error(`Invalid cart input: ${parsed.error.message}`);
  }

  const normalized: NormalizedCartLine[] = [];

  for (const line of parsed.data) {
    const [ci] = await db
      .select()
      .from(catalogItemsTable)
      .where(and(eq(catalogItemsTable.id, line.catalogItemId), eq(catalogItemsTable.tenantId, tenantId)))
      .limit(1);

    if (!ci) {
      throw new CheckoutMappingError(line.catalogItemId, "catalog_item_not_found",
        `Catalog item ${line.catalogItemId} not found`);
    }

    // Woo's live response is authoritative for orderability; is_available is
    // only a synchronized snapshot. Local items keep the existing sale gate.
    if (ci.isWooManaged === true ? !isCatalogItemLifecycleEligible(ci) : !isCatalogItemForSale(ci)) {
      throw new CheckoutMappingError(line.catalogItemId, "item_unavailable",
        `Catalog item ${line.catalogItemId} is not available for purchase`);
    }

    const lifecycle = ci.metadata && typeof ci.metadata === "object" && !Array.isArray(ci.metadata)
      ? ci.metadata as Record<string, unknown> : {};
    if (lifecycle.isVisible === false) {
      throw new CheckoutMappingError(line.catalogItemId, "item_unavailable",
        `Catalog item ${line.catalogItemId} is not available for purchase`);
    }

    const merchantBrand = inferMerchantBrand(ci);
    const isWooManaged = ci.isWooManaged === true;
    const source_type: "local_mapped" | "woo" = isWooManaged ? "woo" : "local_mapped";

    // ── Universal Alavont → safe checkout enforcement ───────────────────────
    // Alavont-branded catalog rows are converted from canonical Safe fields.
    // A merchant SKU that still looks like an Alavont identifier is data drift,
    // but it must not block conversion when Safe fields are present; downstream
    // payloads receive a generated LC-{catalogItemId} SKU instead.
    if (merchantBrand === "alavont") {
      const mode = ci.merchantProcessingMode ?? "mapped_lucifer";
      const SUPPORTED_ALAVONT_MODES = new Set(["mapped_lucifer", "comp_only"]);
      if (!SUPPORTED_ALAVONT_MODES.has(mode)) {
        logger.warn({ catalogItemId: line.catalogItemId, mode }, "Alavont item has unsupported processing mode — safe checkout conversion will use canonical Safe fields");
      }
    }

    if (source_type === "woo") {
      if (!ci.wooProductId) {
        throw new CheckoutMappingError(line.catalogItemId, "missing_woo_product_id",
          `Catalog item ${line.catalogItemId} has is_woo_managed=true but missing woo_product_id. ` +
          `Cannot route to WooCommerce without a product ID.`);
      }
    }

    const catalog_display_name = ci.alavontName ?? ci.name;
    const customerSafeName = firstNonEmpty(ci.customerSafeName);
    const customerSafeDescription = firstNonEmpty(ci.customerSafeDescription);
    const branded_name = customerSafeName;
    if (!branded_name) {
      throw new CheckoutMappingError(
        line.catalogItemId,
        "missing_branded_checkout_name",
        `Catalog item ${line.catalogItemId} has no usable branded checkout name fallback.`,
        ["customer_safe_name"],
      );
    }
    const merchant_name = branded_name;
    const receipt_alavont_name = ci.alavontName ?? ci.name;
    const receipt_lucifer_name = branded_name;
    const merchant_image_url =
      source_type === "woo"
        ? (ci.merchantImage ?? ci.imageUrl ?? null)
        : (ci.merchantImage ?? null);
    // Never expose an Alavont-shaped SKU to merchant/provider payloads. When
    // the persisted Alavont row has a missing or Alavont-shaped merchant SKU,
    // synthesize a safe merchant SKU from the server-side catalog id.
    const merchant_sku =
      merchantBrand === "alavont"
        ? (looksLikeAlavontSku(ci.merchantSku, ci.alavontId) || !firstNonEmpty(ci.merchantSku)
            ? generatedSafeMerchantSku(ci.id)
            : firstNonEmpty(ci.merchantSku))
        : (ci.merchantSku ?? ci.wooProductId ?? ci.sku ?? null);
    const display_name = firstNonEmpty(ci.alavontName, ci.displayName, ci.name) ?? ci.name;
    const display_description = firstNonEmpty(ci.alavontDescription, ci.displayDescription, ci.description) ?? "Curated by Zappy for a premium checkout experience.";
    const display_category = firstNonEmpty(ci.alavontCategory, ci.displayCategory, ci.category) ?? ci.category;
    const display_image = firstNonEmpty(ci.alavontImageUrl, ci.displayImage, ci.imageUrl);
    const merchant_brand_name = firstNonEmpty(ci.merchantBrandName, ci.merchantName, "Supplier") ?? "Supplier";
    const marketing_copy = firstNonEmpty(
      ci.marketingCopy,
      ci.upsellCopy,
      "Converted into a customer-ready branded checkout presentation.",
    ) ?? "Converted into a customer-ready branded checkout presentation.";
    const customer_safe_name = branded_name;
    const customer_safe_description = customerSafeDescription;
    // The explicitly curated merchant category is the canonical customer-safe
    // category. The mapped Lucifer Cruz category remains a legacy fallback;
    // neither raw catalog nor supplier categories are accepted here.
    const customer_safe_category = firstNonEmpty(ci.merchantCategory, ci.luciferCruzCategory);
    const customer_safe_image = firstNonEmpty(ci.merchantImage);
    if (requireCompleteSafeFields) {
      const missingSafeFields = missingSafeFieldNames({
        customer_safe_name: customerSafeName,
        customer_safe_description: customerSafeDescription,
        customer_safe_category,
      });
      if (missingSafeFields.length > 0) {
        throw new CheckoutMappingError(
          line.catalogItemId,
          "missing_safe_fields",
          `Catalog item ${line.catalogItemId} is missing safe checkout fields: ${missingSafeFields.join(", ")}.`,
          missingSafeFields,
        );
      }
    }
    let retailUnitPrice: number;
    try {
      retailUnitPrice = resolveEffectiveCatalogUnitPrice(ci);
    } catch (error) {
      throw new CheckoutMappingError(
        line.catalogItemId,
        "invalid_sale_price_configuration",
        error instanceof Error ? error.message : "Invalid sale price configuration",
      );
    }
    const unit_price = resolveEmployeeUnitPrice(retailUnitPrice, ci.homiePrice as string | null, employeePricing?.isCurrentEmployee === true);
    const line_subtotal = parseFloat((unit_price * line.quantity).toFixed(2));

    const normalizedLine: NormalizedCartLine = {
      original_catalog_item_id: ci.id,
      catalog_item_id: ci.id,
      source_type,
      is_local_alavont: !isWooManaged && ci.isLocalAlavont !== false,
      merchant_brand: merchantBrand,
      catalog_display_name,
      merchant_name,
      merchant_sku,
      display_name,
      display_description,
      display_category,
      display_image,
      merchant_brand_name,
      marketing_copy,
      customer_safe_name: customer_safe_name ?? merchant_name,
      customer_safe_description: customer_safe_description ?? marketing_copy,
      customer_safe_category: customer_safe_category ?? "Safe Checkout",
      customer_safe_image,
      upsell_copy: firstNonEmpty(ci.upsellCopy),
      promo_badges: ci.promoBadges ?? [],
      receipt_alavont_name,
      receipt_lucifer_name,
      merchant_image_url,
      unit_price,
      receiptPricing: {
        saleUnitCents: dollarsToCents(retailUnitPrice) < dollarsToCents(String(ci.regularPrice ?? "").trim() || ci.price)
          ? dollarsToCents(retailUnitPrice) : null,
        employeeDiscountCents: employeePricing?.isCurrentEmployee === true
          ? Math.max(0, dollarsToCents(retailUnitPrice) - dollarsToCents(unit_price)) * line.quantity : 0,
        employeeDiscountPercent: employeePricing?.isCurrentEmployee === true && !String(ci.homiePrice ?? "").trim()
          ? EMPLOYEE_PERCENT_OFF : null,
      },
      quantity: line.quantity,
      line_subtotal,
      is_taxable: ci.isTaxable,
      alavont_id: ci.alavontId ?? null,
      woo_product_id: ci.wooProductId ?? null,
      woo_variation_id: ci.wooVariationId ?? null,
      lab_name: ci.labName ?? null,
      receipt_name: ci.receiptName ?? null,
      label_name: ci.labelName ?? null,
    };

    logger.info({
      event: "checkout_normalization",
      cart_item_id: line.catalogItemId,
      source_type,
      merchant_brand: merchantBrand,
      catalog_display_name,
      merchant_name,
      receipt_mode: receiptMode ?? "not_specified",
    }, "Cart line normalized");

    normalized.push(normalizedLine);
  }

  return normalized;
}

// Server-side authoritative totals. Clients NEVER supply these — any
// unitPrice/total in the request is rejected by the strict CartLineInput
// schema, and the order's subtotal/tax/total is rederived here from DB prices.
export function computeCheckoutTotals(lines: NormalizedCartLine[], settings?: { taxMode: "added" | "included"; taxRate: number; taxJurisdiction: string; taxConfigurationId: number }): CheckoutTotals {
  if (!settings && process.env.NODE_ENV !== "test") throw new TaxConfigurationError("An effective location sales-tax configuration is required");
  const effectiveSettings = settings ?? { taxMode: "added" as const, taxRate: 0.08, taxJurisdiction: "TEST_ONLY", taxConfigurationId: -1 };
  const subtotal = parseFloat(lines.reduce((s, l) => s + l.line_subtotal, 0).toFixed(2));
  const taxableSubtotal = parseFloat(lines.filter(l => l.is_taxable !== false).reduce((s, l) => s + l.line_subtotal, 0).toFixed(2));
  const nonTaxableSubtotal = parseFloat((subtotal - taxableSubtotal).toFixed(2));
  const taxRate = effectiveSettings.taxRate;
  const taxMode = effectiveSettings.taxMode;
  if (taxMode === "included") {
    const tax = parseFloat((taxableSubtotal - taxableSubtotal / (1 + taxRate)).toFixed(2));
    return { subtotal, taxableSubtotal, nonTaxableSubtotal, tax, total: subtotal, taxRate, taxMode, taxJurisdiction: effectiveSettings.taxJurisdiction, taxConfigurationId: effectiveSettings.taxConfigurationId };
  }
  const tax = parseFloat((taxableSubtotal * taxRate).toFixed(2));
  const total = parseFloat((subtotal + tax).toFixed(2));
  return { subtotal, taxableSubtotal, nonTaxableSubtotal, tax, total, taxRate, taxMode, taxJurisdiction: effectiveSettings.taxJurisdiction, taxConfigurationId: effectiveSettings.taxConfigurationId };
}

export function buildMerchantPayloadLines(
  normalizedLines: NormalizedCartLine[],
  merchantImageEnabled = true
): Array<{
  name: string;
  image_url: string | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  source_type: string;
  merchant_sku: string | null;
  woo_product_id: string | null;
  woo_variation_id: string | null;
}> {
  return normalizedLines.map(line => ({
    name: line.customer_safe_name ?? line.merchant_name,
    image_url: merchantImageEnabled ? (line.customer_safe_image || line.merchant_image_url) : null,
    description: line.customer_safe_description,
    category: line.customer_safe_category,
    quantity: line.quantity,
    unit_price: line.unit_price,
    total_price: parseFloat((line.unit_price * line.quantity).toFixed(2)),
    source_type: line.source_type,
    merchant_sku: line.merchant_sku,
    woo_product_id: line.woo_product_id,
    woo_variation_id: line.woo_variation_id,
  }));
}

export function buildReceiptLines(
  normalizedLines: NormalizedCartLine[],
  receiptLineNameMode: "alavont_only" | "lucifer_only" | "both"
): Array<{ name: string; quantity: number; unit_price: number; lab_name: string | null }> {
  const result: Array<{ name: string; quantity: number; unit_price: number; lab_name: string | null }> = [];
  for (const line of normalizedLines) {
    if (receiptLineNameMode === "alavont_only") {
      result.push({
        name: line.receipt_alavont_name,
        quantity: line.quantity,
        unit_price: line.unit_price,
        lab_name: line.lab_name,
      });
    } else if (receiptLineNameMode === "lucifer_only") {
      result.push({
        name: line.receipt_lucifer_name,
        quantity: line.quantity,
        unit_price: line.unit_price,
        lab_name: line.lab_name,
      });
    } else {
      result.push({
        name: line.receipt_alavont_name,
        quantity: line.quantity,
        unit_price: line.unit_price,
        lab_name: line.lab_name,
      });
      if (line.receipt_lucifer_name !== line.receipt_alavont_name) {
        result.push({
          name: `LC: ${line.receipt_lucifer_name}`,
          quantity: line.quantity,
          unit_price: 0,
          lab_name: null,
        });
      }
    }
  }
  return result;
}
