import { Router, type IRouter, type Request } from "express";
import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { requireAuth, loadDbUser, requireDbUser, requireApproved, writeAuditLog } from "../lib/auth";
import { hasPermission } from "../lib/roles";
import { createBusinessSettingsPatchSchema } from "../config/configSchemas";
import { createBrandingPatchSchema } from "../config/configSchemas";
import { changedBusinessFieldNames, compactUserAgent, hashForAudit } from "../config/configRedaction";
import { getTenantSettings, updateTenantBusinessSettings } from "../config/tenantConfig";
import type { TenantCrawlerSettings } from "../lib/crawlerPolicy";
import { normalizeRole } from "../lib/roles";

const router: IRouter = Router();
router.use(requireAuth, loadDbUser, requireDbUser, requireApproved);

function actorTenantId(req: Request): number | null {
  const tenantId = req.dbUser?.tenantId;
  return Number.isInteger(tenantId) && Number(tenantId) > 0 ? Number(tenantId) : null;
}

function runtimeEnvironment(): string {
  return process.env.NODE_ENV ?? "production";
}

function zodError(error: { issues?: Array<{ path: Array<string | number>; message: string }> }) {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues ?? []) {
    const path = issue.path.join(".") || "root";
    fieldErrors[path] = issue.message;
  }
  return fieldErrors;
}

const crawlerPatchSchema = z.object({
  searchIndexingEnabled: z.boolean().optional(),
  searchFollowingEnabled: z.boolean().optional(),
  aiTrainingCrawlingEnabled: z.boolean().optional(),
  aiSearchCrawlingEnabled: z.boolean().optional(),
  imageIndexingEnabled: z.boolean().optional(),
  searchPreviewsEnabled: z.boolean().optional(),
  publicSitemapEnabled: z.boolean().optional(),
}).strict();
const globalCrawlerPatchSchema = crawlerPatchSchema.extend({
  fullCrawlerRestrictionEnabled: z.boolean().optional(),
  deindexingEnabled: z.boolean().optional(),
}).strict();

function isGlobalAdmin(req: Request): boolean {
  return normalizeRole(req.dbUser?.role) === "global_admin";
}

router.get("/settings/crawler-visibility/global", async (req, res): Promise<void> => {
  if (!isGlobalAdmin(req)) return void res.status(403).json({ error: "Global administrator role required" });
  const { auditLogsTable, db } = await import("@workspace/db");
  const { DEFAULT_GLOBAL_CRAWLER_SETTINGS, getGlobalCrawlerSettings } = await import("../lib/crawlerPolicy");
  const result = await getGlobalCrawlerSettings();
  const [lastModified] = await db.select({ actorEmail: auditLogsTable.actorEmail, actorId: auditLogsTable.actorId, createdAt: auditLogsTable.createdAt })
    .from(auditLogsTable).where(eq(auditLogsTable.resourceType, "global_crawler_settings")).orderBy(desc(auditLogsTable.createdAt)).limit(1);
  res.json({ ...result, defaults: DEFAULT_GLOBAL_CRAWLER_SETTINGS, lastModified: lastModified ?? null });
});

router.patch("/settings/crawler-visibility/global", async (req, res): Promise<void> => {
  if (!isGlobalAdmin(req)) return void res.status(403).json({ error: "Global administrator role required" });
  const parsed = globalCrawlerPatchSchema.safeParse(req.body ?? {});
  if (!parsed.success || Object.keys(parsed.data).length === 0) return void res.status(400).json({ error: "Invalid crawler visibility settings", fieldErrors: parsed.success ? undefined : zodError(parsed.error) });
  try {
    const { auditLogsTable, db, globalCrawlerSettingsTable } = await import("@workspace/db");
    const updated = await db.transaction(async (tx) => {
      const [before] = await tx.select().from(globalCrawlerSettingsTable).where(eq(globalCrawlerSettingsTable.id, 1)).limit(1);
      if (!before) throw new Error("Global crawler settings are unavailable; migration must be applied");
      const [after] = await tx.update(globalCrawlerSettingsTable).set({ ...parsed.data, updatedByUserId: req.dbUser!.id }).where(eq(globalCrawlerSettingsTable.id, 1)).returning();
      if (!after) throw new Error("Global crawler settings update failed");
      await tx.insert(auditLogsTable).values({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email ?? "", actorRole: req.dbUser!.role, tenantId: null, action: "crawler_visibility.global_updated", resourceType: "global_crawler_settings", resourceId: "global", metadata: { scope: "global", previous: before, next: after, requestId: req.id }, ipAddress: req.ip });
      return after;
    });
    res.json(updated);
  } catch {
    res.status(503).json({ error: "Crawler visibility settings could not be saved; no change was applied" });
  }
});

router.get("/settings/crawler-visibility", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) return void res.status(403).json({ error: "Tenant-scoped crawler settings require an assigned tenant" });
  if (!(await hasPermission(req.dbUser, "settings.view", tenantId))) return void res.status(403).json({ error: "Forbidden: missing permission", permission: "settings.view" });
  const { auditLogsTable, db, tenantsTable } = await import("@workspace/db");
  const { getGlobalCrawlerSettings, resolveCrawlerPolicy, crawlerPolicyPermissionCeiling, tenantCrawlerSettings } = await import("../lib/crawlerPolicy");
  const global = await getGlobalCrawlerSettings();
  const [tenant] = await db.select({ settings: tenantsTable.settings }).from(tenantsTable).where(eq(tenantsTable.id, tenantId)).limit(1);
  const tenantPolicy = tenantCrawlerSettings(tenant?.settings);
  const policyInput = { isPublicStorefront: true, settingsAvailable: global.available && !!tenant, global: global.settings };
  const effective = resolveCrawlerPolicy({ ...policyInput, tenant: tenantPolicy });
  const permissionCeiling = crawlerPolicyPermissionCeiling(policyInput);
  const [lastModified] = await db.select({ actorEmail: auditLogsTable.actorEmail, actorId: auditLogsTable.actorId, createdAt: auditLogsTable.createdAt })
    .from(auditLogsTable).where(and(eq(auditLogsTable.resourceType, "tenant_crawler_settings"), eq(auditLogsTable.tenantId, tenantId))).orderBy(desc(auditLogsTable.createdAt)).limit(1);
  res.json({ tenant: tenantPolicy, effective, permissionCeiling, lastModified: lastModified ?? null });
});

router.patch("/settings/crawler-visibility", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) return void res.status(403).json({ error: "Tenant-scoped crawler settings require an assigned tenant" });
  if (!(await hasPermission(req.dbUser, "settings.edit_business", tenantId))) return void res.status(403).json({ error: "Forbidden: missing permission", permission: "settings.edit_business" });
  const parsed = crawlerPatchSchema.safeParse(req.body ?? {});
  if (!parsed.success || Object.keys(parsed.data).length === 0) return void res.status(400).json({ error: "Invalid crawler visibility settings", fieldErrors: parsed.success ? undefined : zodError(parsed.error) });
  try {
    const { auditLogsTable, db, tenantsTable } = await import("@workspace/db");
    const { getTenantCrawlerPolicy, tenantCrawlerSettings } = await import("../lib/crawlerPolicy");
    const result = await db.transaction(async (tx) => {
      const [tenant] = await tx.select({ settings: tenantsTable.settings }).from(tenantsTable).where(eq(tenantsTable.id, tenantId)).limit(1);
      if (!tenant) return null;
      const previous = tenantCrawlerSettings(tenant.settings);
      const next: TenantCrawlerSettings = { ...previous, ...parsed.data };
      const settings = tenant.settings && typeof tenant.settings === "object" && !Array.isArray(tenant.settings) ? tenant.settings as Record<string, unknown> : {};
      await tx.update(tenantsTable).set({ settings: { ...settings, crawlerVisibility: next } }).where(eq(tenantsTable.id, tenantId));
      await tx.insert(auditLogsTable).values({ actorId: req.dbUser!.id, actorEmail: req.dbUser!.email ?? "", actorRole: req.dbUser!.role, tenantId, action: "crawler_visibility.tenant_updated", resourceType: "tenant_crawler_settings", resourceId: String(tenantId), metadata: { scope: "tenant", previous, next, requestId: req.id }, ipAddress: req.ip });
      return next;
    });
    if (!result) return void res.status(404).json({ error: "Tenant not found" });
    res.json({ tenant: result, effective: await getTenantCrawlerPolicy(tenantId) });
  } catch {
    res.status(503).json({ error: "Crawler visibility settings could not be saved; no change was applied" });
  }
});

router.get("/settings", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) {
    res.status(403).json({ error: "Tenant-scoped settings require an assigned tenant" });
    return;
  }
  if (!(await hasPermission(req.dbUser, "settings.view", tenantId))) {
    res.status(403).json({ error: "Forbidden: missing permission", permission: "settings.view" });
    return;
  }
  const settings = await getTenantSettings(tenantId);
  if (!settings) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }
  res.json(settings);
});

router.get("/branding", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) return void res.status(403).json({ error: "Tenant-scoped branding requires an assigned tenant" });
  const { getBranding } = await import("../config/brandingConfig");
  const branding = await getBranding(tenantId);
  if (!branding) return void res.status(404).json({ error: "Tenant not found" });
  res.json(branding);
});

router.patch("/settings/branding", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) return void res.status(403).json({ error: "Tenant-scoped branding requires an assigned tenant" });
  if (!(await hasPermission(req.dbUser, "settings.edit_business", tenantId))) {
    return void res.status(403).json({ error: "Forbidden: missing permission", permission: "settings.edit_business" });
  }
  const parsed = createBrandingPatchSchema({ runtimeEnvironment: runtimeEnvironment() }).safeParse(req.body ?? {});
  if (!parsed.success) return void res.status(400).json({ error: "Invalid branding settings", fieldErrors: zodError(parsed.error) });
  const { updateBranding } = await import("../config/brandingConfig");
  const updated = await updateBranding(tenantId, parsed.data);
  if (!updated) return void res.status(404).json({ error: "Tenant not found" });
  await writeAuditLog({
    actorId: req.dbUser!.id,
    actorEmail: req.dbUser!.email,
    actorRole: req.dbUser!.role,
    tenantId,
    action: "tenant_settings.branding_updated",
    resourceType: "tenant_branding",
    resourceId: String(tenantId),
    metadata: { sections: Object.keys(parsed.data), fields: Object.values(parsed.data).flatMap((value) => Object.keys(value ?? {})) },
    ipAddress: req.ip,
  });
  res.json(updated);
});

router.patch("/settings/business", async (req, res): Promise<void> => {
  const tenantId = actorTenantId(req);
  if (!tenantId) {
    res.status(403).json({ error: "Tenant-scoped settings require an assigned tenant" });
    return;
  }
  if (!(await hasPermission(req.dbUser, "settings.edit_business", tenantId))) {
    res.status(403).json({ error: "Forbidden: missing permission", permission: "settings.edit_business" });
    return;
  }

  const parsed = createBusinessSettingsPatchSchema({ runtimeEnvironment: runtimeEnvironment() }).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid business settings", fieldErrors: zodError(parsed.error) });
    return;
  }

  const changedFields = changedBusinessFieldNames(parsed.data as Record<string, unknown>);
  const result = await updateTenantBusinessSettings({ tenantId, actorUserId: req.dbUser!.id, patch: parsed.data });
  if (result.missing) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }
  if (result.stale || !result.updated) {
    const latest = await getTenantSettings(tenantId);
    res.status(409).json({ error: "Business settings version is stale", currentVersion: latest?.business.version ?? null, settings: latest });
    return;
  }

  await writeAuditLog({
    actorId: req.dbUser!.id,
    actorEmail: req.dbUser!.email,
    actorRole: req.dbUser!.role,
    tenantId,
    action: "tenant_settings.business_updated",
    resourceType: "tenant_settings",
    resourceId: String(tenantId),
    metadata: {
      changedFields,
      requestId: req.id,
      payloadHash: hashForAudit({ version: parsed.data.version, changedFields }),
      userAgent: compactUserAgent(req.get("user-agent")),
    },
  });

  res.json(result.updated);
});

export default router;
