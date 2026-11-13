import {
  pgTable,
  serial,
  integer,
  boolean,
  text,
  timestamp,
  numeric,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { tenantsTable } from "./tenants";

export const adminSettingsTable = pgTable("admin_settings", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenantsTable.id),
  // Product
  menuImportEnabled: boolean("menu_import_enabled").notNull().default(true),
  showOutOfStock: boolean("show_out_of_stock").notNull().default(false),
  // Checkout
  enabledProcessors: text("enabled_processors").array().notNull().default(["paypal"]),
  checkoutConversionPreview: boolean("checkout_conversion_preview").notNull().default(false),
  salesTaxMode: text("sales_tax_mode").notNull().default("added"),
  salesTaxRate: numeric("sales_tax_rate", { precision: 6, scale: 5 }).notNull().default("0.08"),
  cashDiscountEnabled: boolean("cash_discount_enabled").notNull().default(false),
  cashDiscountType: text("cash_discount_type").notNull().default("percentage"),
  cashDiscountValue: numeric("cash_discount_value", { precision: 12, scale: 4 }).notNull().default("0"),
  merchantImageEnabled: boolean("merchant_image_enabled").notNull().default(true),
  merchantProcessorConfig: text("merchant_processor_config"),
  // Printing
  autoPrintOnPayment: boolean("auto_print_on_payment").notNull().default(false),
  receiptTemplateStyle: text("receipt_template_style").notNull().default("standard"),
  labelTemplateStyle: text("label_template_style").notNull().default("standard"),
  // Purge
  purgeMode: text("purge_mode").notNull().default("delayed"), // immediate | delayed | partial
  purgeDelayHours: integer("purge_delay_hours").notNull().default(72),
  keepAuditToken: boolean("keep_audit_token").notNull().default(true),
  keepFailedPaymentLogs: boolean("keep_failed_payment_logs").notNull().default(true),
  pettyCash: numeric("petty_cash", { precision: 10, scale: 2 }).default("0"),
  cashDiscrepancyReasonThreshold: numeric("cash_discrepancy_reason_threshold", { precision: 10, scale: 2 }).notNull().default("0"),
  receiptLineNameMode: text("receipt_line_name_mode").notNull().default("lucifer_only"),
  // WooCommerce integration credentials.
  // Consumer key/secret are stored as AES-256-GCM ciphertext (see api-server lib/crypto.ts).
  // Store origins are tenant-owned configuration. No merchant-specific default.
  wcStoreUrl: text("wc_store_url"),
  wcConsumerKey: text("wc_consumer_key"),
  wcConsumerSecret: text("wc_consumer_secret"),
  wcWebhookSecret: text("wc_webhook_secret"),
  wcEnabled: boolean("wc_enabled").notNull().default(true),
  // Task #12: Order routing rule
  //   round_robin | least_recent_order | supervisor_manual_assignment
  orderRoutingRule: text("order_routing_rule").notNull().default("round_robin"),
  // Default ETA (minutes) used to compute customer hourglass when no per-order override is set
  defaultEtaMinutes: integer("default_eta_minutes").notNull().default(30),
  // Admin-editable AI concierge system prompt. NULL → server falls back to
  // DEFAULT_AI_CONCIERGE_PROMPT in routes/ai.ts. Supports placeholders
  // {{itemCount}} and {{catalog}} substituted at request time.
  aiConciergePrompt: text("ai_concierge_prompt"),
  conciergeIntroSteps: text("concierge_intro_steps"),
  conciergePromotedItemIds: text("concierge_promoted_item_ids"),
  catalogBannerImages: text("catalog_banner_images"),
  importTemplateSpec: text("import_template_spec"),
  pickupInstructionOptions: text("pickup_instruction_options"),
  shiftLocationOptions: text("shift_location_options"),
  deliveryOptions: text("delivery_options"),
  printerNetworkConfig: text("printer_network_config"),
  privacyModeEnabled: boolean("privacy_mode_enabled").notNull().default(true),
  sensitiveScreensProtectionEnabled: boolean("sensitive_screens_protection_enabled").notNull().default(true),
  watermarkSensitiveScreens: boolean("watermark_sensitive_screens").notNull().default(true),
  privacyBlurOnBackground: boolean("privacy_blur_on_background").notNull().default(true),
  privacyPrintBlockingEnabled: boolean("privacy_print_blocking_enabled").notNull().default(true),
  privacyProtectedRoles: text("privacy_protected_roles").array().notNull().default(["user", "csr", "supervisor", "admin", "global_admin"]),
  // Capture-aware screen privacy is intentionally opt-in. Existing tenants
  // remain off until an administrator validates the supported browser flow.
  screenPrivacyMode: text("screen_privacy_mode").notNull().default("off"),
  customerDisclaimerText: text("customer_disclaimer_text").notNull().default("Before using MyOrder.fun, you confirm that you are authorized to access this customer account, that the information you provide is accurate, and that you agree to follow all applicable terms, privacy, ordering, pickup, and payment policies."),
  customerDisclaimerVersion: integer("customer_disclaimer_version").notNull().default(1),
  feedbackArchiveReviewedAfterDays: integer("feedback_archive_reviewed_after_days"),
  feedbackArchiveUnreadAfterDays: integer("feedback_archive_unread_after_days"),
  feedbackArchiveUnreadEnabled: boolean("feedback_archive_unread_enabled").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, table => ({
  tenantUnique: uniqueIndex("admin_settings_tenant_id_unique_idx").on(table.tenantId),
}));

export type AdminSettings = typeof adminSettingsTable.$inferSelect;
export type InsertAdminSettings = typeof adminSettingsTable.$inferInsert;
