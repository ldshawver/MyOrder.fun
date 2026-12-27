import { Router, type IRouter } from "express";
import { and, eq, ne, sql } from "drizzle-orm";
import { db, usersTable, tenantsTable, notificationsTable, onboardingRequestsTable, auditLogsTable } from "@workspace/db";
import {
  GetCurrentUserResponse,
  ListUsersQueryParams,
  ListUsersResponse,
  UpdateUserRoleParams,
  UpdateUserRoleResponse,
} from "@workspace/api-zod";
import { requireAuth, loadDbUser, requireRole, requireDbUser, requireApproved, writeAuditLog, normalizeRole as normalizeAuthRole, isConfiguredAccountOwner, requireAccountOwner, requireRecentOwnerAuth } from "../lib/auth";
import { isKnownRole, type CanonicalRole } from "../lib/roles";
import { logger } from "../lib/logger";
import { z } from "zod/v4";
import { clerkClient } from "@clerk/express";
import { syncUserToClerk, syncProfileToClerk } from "../lib/clerkSync";
import { deliveryContactPhone } from "../lib/deliveryContactPhone";
import { ensureProvisioningSchema, normalizeEmail, fetchAndProvisionClerkUser } from "../lib/userProvisioning";
import { normalizeNotificationPreferences, notificationPreferencesSchema } from "../lib/notificationPrefs";
import { assertTemporaryProfileImage, finalizeProfileImage } from "../lib/profileImageStore";

// E.164-ish: optional leading +, then digits/spaces/dashes, total 7–20 chars.
const PHONE_REGEX = /^\+?[\d\s-]{7,20}$/;

const UpdateCurrentUserBody = z.object({
  firstName: z.string().trim().max(100).nullish(),
  lastName: z.string().trim().max(100).nullish(),
  contactPhone: z
    .string()
    .trim()
    .refine((v) => v === "" || PHONE_REGEX.test(v), {
      message: "Invalid phone number — use E.164 or +? digits/spaces/dashes (7–20 chars)",
    })
    .nullish(),
  avatarUrl: z.string().trim().regex(/^\/api\/profile-images\/[0-9a-f-]{36}$/i, "Choose a validated profile image upload.").nullish(),
  profileImageUploadId: z.string().uuid().optional(),
  email: z.string().trim().email().max(200).optional(),
  notificationPreferences: notificationPreferencesSchema.nullish(),
}).strict();

const router: IRouter = Router();
let usersListSchemaEnsured = false;

type ValidRole = CanonicalRole;
type ValidStatus = "pending" | "approved" | "rejected" | "deactivated";

function normalizeRole(role: unknown): ValidRole {
  return normalizeAuthRole(role) as ValidRole;
}

function normalizeStatus(status: unknown): ValidStatus {
  if (
    status === "pending" ||
    status === "approved" ||
    status === "rejected" ||
    status === "deactivated"
  ) {
    return status;
  }
  logger.warn({ rawStatus: status }, "Invalid user status value in DB — defaulting to 'pending'");
  return "pending";
}

function hasRealClerkUserId(clerkId: string | null | undefined): clerkId is string {
  return !!clerkId && !clerkId.startsWith("pending_invite:") && !clerkId.startsWith("pending_request:");
}

const RoleValue = z.string().refine((value) => isKnownRole(value), { message: "Invalid role" }).transform((value) => normalizeRole(value));
const RoleBody = z.object({ role: RoleValue });
const UpdateMemberProfileBody = z.object({
  firstName: z.string().trim().max(100).nullish(),
  lastName: z.string().trim().max(100).nullish(),
  contactPhone: z.string().trim().refine((v) => v === "" || PHONE_REGEX.test(v)).nullish(),
  profileImageUploadId: z.string().uuid().optional(),
  isCurrentEmployee: z.boolean().optional(),
}).strict();

function roleRank(role: ValidRole): number {
  return { user: 0, csr: 1, supervisor: 2, admin: 3, global_admin: 4 }[role];
}

function canAssignRole(actor: typeof usersTable.$inferSelect, target: typeof usersTable.$inferSelect, targetRole: ValidRole): boolean {
  const actorRole = normalizeRole(actor.role);
  const currentTargetRole = normalizeRole(target.role);
  if (actor.id === target.id && roleRank(targetRole) > roleRank(currentTargetRole)) return false;
  if (actorRole === "global_admin") return true;
  if (actorRole === "admin") return targetRole === "user" || targetRole === "csr" || targetRole === "supervisor" || targetRole === "admin";
  if (actorRole === "supervisor") return targetRole === "user" || targetRole === "csr";
  return false;
}

function canManageUserInTenant(actor: typeof usersTable.$inferSelect, target: typeof usersTable.$inferSelect): boolean {
  const actorRole = normalizeRole(actor.role);
  const targetRole = normalizeRole(target.role);
  if (actor.id === target.id) return false;
  if (actorRole === "global_admin") return true;
  if (!["admin", "supervisor"].includes(actorRole)) return false;
  if (actor.tenantId == null && target.tenantId != null) return false;
  if (actor.tenantId != null && target.tenantId != null && actor.tenantId !== target.tenantId) return false;
  if (actorRole === "supervisor" && !["user", "csr"].includes(targetRole)) return false;
  if (actorRole === "admin" && targetRole === "global_admin") return false;
  return true;
}

function canEditMemberProfile(actor: typeof usersTable.$inferSelect, target: typeof usersTable.$inferSelect): boolean {
  const actorRole = normalizeRole(actor.role);
  if (actor.id === target.id) return false;
  if (actorRole === "global_admin") return true;
  if (!(["admin", "supervisor"] as string[]).includes(actorRole)) return false;
  if (actor.tenantId == null || target.tenantId !== actor.tenantId) return false;
  return roleRank(actorRole) > roleRank(normalizeRole(target.role));
}

async function ensureUsersListSchema(): Promise<void> {
  if (usersListSchemaEnsured) return;

  const statements = [
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "mfa_enabled" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "mfa_secret" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "mfa_backup_codes" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "first_name" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_name" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "contact_phone" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "avatar_url" text`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notification_preferences" jsonb DEFAULT '{"inAppAlerts":true,"smsTexts":true,"emails":true,"inAppAlertMode":"sound"}'::jsonb`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'pending'`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_default_tech" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_current_employee" boolean NOT NULL DEFAULT false`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,
    sql`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,
  ];

  for (const statement of statements) {
    await db.execute(statement);
  }
  usersListSchemaEnsured = true;
}

/** An onboarding decision never approves a member account. */
function onboardingStatusToUserStatus(status: string | null | undefined): "pending" | "rejected" {
  if (status === "rejected") return "rejected";
  return "pending";
}

async function syncOnboardingRequestsToPendingUsers(): Promise<void> {
  const requests = await db.select().from(onboardingRequestsTable);

  for (const request of requests) {
    const email = request.contactEmail?.trim();
    if (!email) continue;

    try {
      const [existing] = await db
        .select({
          id: usersTable.id,
          firstName: usersTable.firstName,
          lastName: usersTable.lastName,
          contactPhone: usersTable.contactPhone,
          status: usersTable.status,
        })
        .from(usersTable)
        .where(sql`lower(${usersTable.email}) = lower(${email})`)
        .limit(1);
      if (existing) {
        const updates: Partial<typeof usersTable.$inferInsert> = {};
        if (!existing.firstName && request.contactName) updates.firstName = request.contactName;
        if (!existing.contactPhone && request.contactPhone) updates.contactPhone = request.contactPhone;
        const requestStatus = onboardingStatusToUserStatus(request.status);
        if (existing.status !== "approved" && existing.status !== requestStatus) updates.status = requestStatus;
        if (Object.keys(updates).length > 0) {
          updates.updatedAt = new Date();
          await db.update(usersTable).set(updates).where(eq(usersTable.id, existing.id));
        }
        continue;
      }

      await db.insert(usersTable).values({
        clerkId: `pending_request:${email.toLowerCase()}`,
        email,
        firstName: request.contactName,
        contactPhone: request.contactPhone ?? null,
        role: "user",
        status: onboardingStatusToUserStatus(request.status),
        isActive: true,
      });
    } catch (err) {
      logger.warn({ err, requestId: request.id, email }, "Failed to mirror onboarding request into users table");
    }
  }
}

router.use(requireAuth, loadDbUser, requireDbUser);

// Approval gate with explicit exemptions:
//  - /users/me        — frontend reads status to decide which screen to show
//  - /users/sync      — frontend calls this on load BEFORE it knows the status
//  - /users/me/*      — e.g. /users/me/phone so pending users can add contact info
// All other /users/* routes (list, role change, status change) require approval.
router.use((req, res, next) => {
  // This router is mounted at /api alongside the other feature routers. Do
  // not let its approval policy intercept catalogue (or any other feature)
  // before that feature can apply its own, narrower authorization policy.
  const usersRoute = req.path === "/users" || req.path.startsWith("/users/")
    || req.path === "/admin/users" || req.path.startsWith("/admin/users/");
  if (!usersRoute) return next();

  const ownerMutation = /^\/admin\/users(?:\/(?:all|pending|waitlist)|\/\d+\/(?:approval|status|reconcile)?|\/waitlist\/[^/]+\/(?:invite|reject))?$/.test(req.path);
  if (
    req.path === "/users/me" ||
    req.path === "/users/sync" ||
    req.path.startsWith("/users/me/") ||
    ownerMutation
  ) {
    return next();
  }
  return requireApproved(req, res, next);
});

function profileCompletionRequired(user: typeof usersTable.$inferSelect): boolean {
  const phone = user.contactPhone?.trim() ?? "";
  return !user.firstName?.trim() || !user.lastName?.trim() || !user.email?.trim() || !phone || !PHONE_REGEX.test(phone) || !user.avatarUrl?.trim();
}

function serializeUser(user: typeof usersTable.$inferSelect) {
  const parsed = GetCurrentUserResponse.parse({
    id: user.id,
    clerkId: user.clerkId,
    email: user.email ?? "",
    firstName: user.firstName ?? undefined,
    lastName: user.lastName ?? undefined,
    contactPhone: user.contactPhone ?? undefined,
    avatarUrl: user.avatarUrl ?? undefined,
    notificationPreferences: normalizeNotificationPreferences(user.notificationPreferences),
    role: normalizeRole(user.role),
    mfaEnabled: user.mfaEnabled ?? undefined,
    isActive: user.isActive,
    status: normalizeStatus(user.status),
    isConfiguredOwner: isConfiguredAccountOwner(user),
    createdAt: user.createdAt,
  });
  return { ...parsed, isCurrentEmployee: user.isCurrentEmployee === true, profileCompletionRequired: profileCompletionRequired(user) };
}

// GET /api/users/me
router.get("/users/me", async (req, res): Promise<void> => {
  res.json(serializeUser(req.dbUser!));
});

// Profile-only administration is deliberately separate from role/approval
// workflows. It cannot accept tenant, role, status, or organization fields.
router.patch("/admin/users/:id/profile", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) { res.status(400).json({ error: "Invalid user id" }); return; }
  const body = UpdateMemberProfileBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target) { res.status(404).json({ error: "User not found" }); return; }
  if (!canEditMemberProfile(actor, target)) { res.status(403).json({ error: "Forbidden" }); return; }
  const profileImageUrl = body.data.profileImageUploadId ? `/api/profile-images/${body.data.profileImageUploadId}` : null;
  if (body.data.profileImageUploadId && target.avatarUrl !== profileImageUrl) {
    try { await assertTemporaryProfileImage(body.data.profileImageUploadId, target.email ?? ""); }
    catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : "Please upload the image again." }); return; }
  }
  const updates: Partial<typeof usersTable.$inferInsert> = {};
  if ("firstName" in body.data) updates.firstName = body.data.firstName || null;
  if ("lastName" in body.data) updates.lastName = body.data.lastName || null;
  if ("contactPhone" in body.data) updates.contactPhone = body.data.contactPhone || null;
  if ("isCurrentEmployee" in body.data) updates.isCurrentEmployee = body.data.isCurrentEmployee === true;
  if (profileImageUrl) updates.avatarUrl = profileImageUrl;
  if (!Object.keys(updates).length) { res.json(serializeUser(target)); return; }
  const updated = await db.transaction(async (tx) => {
    const [saved] = await tx.update(usersTable).set(updates).where(eq(usersTable.id, id)).returning();
    if (!saved) throw new Error("Member profile changed while it was being saved.");
    await tx.insert(auditLogsTable).values({
      actorId: actor.id,
      actorEmail: actor.email ?? "",
      actorRole: normalizeRole(actor.role),
      action: "UPDATE_MEMBER_PROFILE",
      tenantId: target.tenantId,
      resourceType: "user",
      resourceId: String(target.id),
      metadata: { fields: Object.keys(updates) },
      ipAddress: req.ip ?? null,
    });
    return saved;
  });
  if (body.data.profileImageUploadId) await finalizeProfileImage(body.data.profileImageUploadId);
  if (hasRealClerkUserId(updated.clerkId) && ("firstName" in updates || "lastName" in updates)) {
    try {
      await syncProfileToClerk(updated.clerkId, {
        firstName: "firstName" in updates ? updated.firstName : undefined,
        lastName: "lastName" in updates ? updated.lastName : undefined,
      });
    } catch { logger.warn("Clerk profile mirror failed after audited member profile update"); }
  }
  res.json(serializeUser(updated));
});

// PATCH /api/users/me — current user updates their own profile
router.patch("/users/me", async (req, res): Promise<void> => {
  const user = req.dbUser!;
  const body = UpdateCurrentUserBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const avatarUrlUploadId = body.data.avatarUrl?.match(/^\/api\/profile-images\/([0-9a-f-]{36})$/i)?.[1];
  if (body.data.profileImageUploadId && avatarUrlUploadId && body.data.profileImageUploadId !== avatarUrlUploadId) {
    res.status(400).json({ error: "Choose one profile image upload per update." });
    return;
  }
  const avatarUploadId = body.data.profileImageUploadId ?? avatarUrlUploadId;
  const profileImageUrl = avatarUploadId ? `/api/profile-images/${avatarUploadId}` : null;
  const imageEmail = (body.data.email?.trim() || user.email || "").trim();
  if (avatarUploadId && user.avatarUrl !== profileImageUrl) {
    try { await assertTemporaryProfileImage(avatarUploadId, imageEmail); }
    catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : "Please upload the image again." }); return; }
  }

  // Build the DB update set ONLY from fields the client actually sent. This
  // ignores unknown fields (Zod .strict already rejected them above) and
  // avoids clobbering values the user did not intend to change.
  const updates: Partial<typeof usersTable.$inferInsert> = {};
  if ("firstName" in body.data) {
    const v = body.data.firstName;
    updates.firstName = v == null || v === "" ? null : v;
  }
  if ("lastName" in body.data) {
    const v = body.data.lastName;
    updates.lastName = v == null || v === "" ? null : v;
  }
  if ("contactPhone" in body.data) {
    const v = body.data.contactPhone;
    updates.contactPhone = v == null || v === "" ? null : v;
  }
  if ("avatarUrl" in body.data && body.data.avatarUrl === null) updates.avatarUrl = null;
  if (avatarUploadId) updates.avatarUrl = profileImageUrl;
  if (body.data.email) {
    const nextEmail = body.data.email.trim();
    const currentEmail = user.email?.trim() ?? "";
    if (currentEmail && currentEmail.toLowerCase() !== nextEmail.toLowerCase()) {
      res.status(400).json({ error: "Email is already set on this account." });
      return;
    }
    if (!currentEmail) {
      updates.email = nextEmail;
      updates.normalizedEmail = normalizeEmail(nextEmail);
    }
  }
  if ("notificationPreferences" in body.data && body.data.notificationPreferences) {
    updates.notificationPreferences = body.data.notificationPreferences;
  }
  if (Object.keys(updates).length === 0) {
    res.json(serializeUser(user));
    return;
  }

  const [updated] = await db
    .update(usersTable)
    .set(updates)
    .where(eq(usersTable.id, user.id))
    .returning();

  // Mirror names to Clerk (best-effort). Contact phone is stored by MyOrder.
  // Skip the call entirely for the `pending_invite:*` sentinel clerkIds —
  // those rows are placeholders for waitlisted users and have no real
  // Clerk account yet.
  const hasRealClerkId = !!updated.clerkId && !updated.clerkId.startsWith("pending_invite:");
  if (
    ("firstName" in updates || "lastName" in updates) &&
    hasRealClerkId
  ) {
    await syncProfileToClerk(updated.clerkId, {
      firstName: "firstName" in updates ? (updates.firstName ?? null) : undefined,
      lastName: "lastName" in updates ? (updates.lastName ?? null) : undefined,
    });
  }

  if (avatarUploadId) await finalizeProfileImage(avatarUploadId);

  await writeAuditLog({
    actorId: user.id,
    actorEmail: user.email,
    actorRole: normalizeRole(user.role),
    action: "UPDATE_OWN_PROFILE",
    tenantId: user.tenantId,
    resourceType: "user",
    resourceId: String(user.id),
    metadata: { fields: Object.keys(updates) },
  });

  res.json(serializeUser(updated));
});

// POST /api/users/sync — called after Clerk sign-in to ensure user record exists
router.post("/users/sync", async (req, res): Promise<void> => {
  res.json(serializeUser(req.dbUser!));
});

// GET /api/users — admin and supervisor see all users
router.get("/users", requireRole("global_admin", "admin", "supervisor"), async (req, res): Promise<void> => {
  const query = ListUsersQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  await ensureUsersListSchema();
  await syncOnboardingRequestsToPendingUsers();

  let rows = await db.select().from(usersTable).orderBy(usersTable.createdAt);
  const actorRole = normalizeRole(req.dbUser!.role);
  if (actorRole !== "global_admin") {
    rows = rows.filter((u) => u.tenantId === req.dbUser!.tenantId && roleRank(actorRole) > roleRank(normalizeRole(u.role)));
  }

  if (query.data.role) {
    // Compare against the normalized role so legacy values still match
    rows = rows.filter(u => normalizeRole(u.role) === query.data.role);
  }

  // Normalize each row before Zod validation:
  //  - role: legacy values (e.g. "customer") default to "user"
  //  - email: nullable in DB but Zod schema requires string — coerce null → ""
  //  - clerkId: shouldn't be null (DB constraint), but guard anyway
  const normalized = rows.map(u => ({
    id: u.id,
    clerkId: u.clerkId ?? "",
    email: u.email ?? "",
    firstName: u.firstName ?? undefined,
    lastName: u.lastName ?? undefined,
    role: normalizeRole(u.role),
    tenantId: u.tenantId ?? undefined,
    mfaEnabled: u.mfaEnabled ?? undefined,
    status: normalizeStatus(u.status),
    isActive: u.isActive ?? true,
    contactPhone: u.contactPhone ?? null,
    avatarUrl: u.avatarUrl ?? null,
    createdAt: u.createdAt,
  }));
  const employeeById = new Map(rows.map(u => [u.id, u.isCurrentEmployee === true]));

  const parsed = ListUsersResponse.safeParse({ users: normalized, total: normalized.length });
  if (!parsed.success) {
    logger.error({ error: parsed.error.message }, "GET /users — response schema validation failed");
    res.status(500).json({ error: "Failed to serialize user list — contact admin", detail: parsed.error.message });
    return;
  }
  res.json({
    ...parsed.data,
    users: parsed.data.users.map(user => ({ ...user, isCurrentEmployee: employeeById.get(user.id) === true })),
  });
});

// PATCH /api/users/me/phone — user updates their own contact phone number
router.patch("/users/me/phone", async (req, res): Promise<void> => {
  const user = req.dbUser!;
  const parsed = z.object({ contactPhone: z.string().max(64) }).strict().safeParse(req.body);
  const phone = parsed.success ? deliveryContactPhone(parsed.data.contactPhone) : null;
  if (!phone) { res.status(422).json({ error: "DELIVERY_CONTACT_PHONE_INVALID", message: "Enter a valid contact phone number (10 US digits or +country code)." }); return; }
  const [updated] = await db
    .update(usersTable)
    .set({ contactPhone: phone })
    .where(eq(usersTable.id, user.id))
    .returning();
  res.json({ contactPhone: updated.contactPhone ?? null });
});

// PATCH /api/users/:id/role — supervisors and admins (legacy path)
// PATCH /api/admin/users/:id/role — admin-only namespace
router.patch("/admin/users/:id/role", requireRole("global_admin", "admin", "supervisor"), updateUserRoleHandler);
router.patch("/users/:id/role", requireRole("global_admin", "admin", "supervisor"), updateUserRoleHandler);

async function updateUserRoleHandler(req: import("express").Request, res: import("express").Response): Promise<void> {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const params = UpdateUserRoleParams.safeParse({ id: parseInt(raw, 10) });
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const body = RoleBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, params.data.id)).limit(1);
  if (!target) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (!canManageUserInTenant(actor, target)) {
    res.status(403).json({ error: "Forbidden: cannot modify user outside tenant" });
    return;
  }

  const newRole = body.data.role;
  if (!canAssignRole(actor, target, newRole)) {
    res.status(403).json({ error: "Forbidden: cannot assign role" });
    return;
  }

  const [updated] = await db.update(usersTable)
    .set({ role: newRole })
    .where(eq(usersTable.id, params.data.id))
    .returning();

  // Mirror role into Clerk publicMetadata so subsequent sign-ins agree.
  if (hasRealClerkUserId(updated.clerkId)) {
    await syncUserToClerk(updated.clerkId, { role: newRole });
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "UPDATE_USER_ROLE",
    resourceType: "user",
    resourceId: String(params.data.id),
    metadata: { newRole: newRole, previousRole: target.role },
    ipAddress: req.ip,
  });

  const data = UpdateUserRoleResponse.parse({
    id: updated.id,
    clerkId: updated.clerkId,
    email: updated.email ?? undefined,
    firstName: updated.firstName ?? undefined,
    lastName: updated.lastName ?? undefined,
    role: normalizeRole(updated.role),
    mfaEnabled: updated.mfaEnabled,
    isActive: updated.isActive,
    createdAt: updated.createdAt,
  });
  res.json(data);
}

const UpdateUserStatusBody = z.object({
  status: z.enum(["pending", "approved", "rejected", "deactivated"]),
}).strict();

// PATCH /api/users/:id/status — admin only (alias also exposed at /api/admin/users/:id/status)
router.patch(["/users/:id/status", "/admin/users/:id/status"], requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid user id" });
    return;
  }

  const body = UpdateUserStatusBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  if (body.data.status === "approved") {
    res.status(400).json({ error: "Use the owner approval endpoint to approve accounts", code: "USE_OWNER_APPROVAL_ENDPOINT" });
    return;
  }

  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (!canManageUserInTenant(actor, target)) {
    res.status(403).json({ error: "Forbidden: cannot modify user outside tenant" });
    return;
  }

  const previousStatus = target.status;
  const newStatus = body.data.status;
  const [updated] = await db
    .update(usersTable)
    .set({ status: newStatus, approvedByClerkId: null, approvedAt: null })
    .where(eq(usersTable.id, id))
    .returning();

  // Mirror status into Clerk publicMetadata so subsequent sign-ins agree.
  if (hasRealClerkUserId(updated.clerkId)) {
    await syncUserToClerk(updated.clerkId, { status: newStatus });
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "UPDATE_USER_STATUS",
    resourceType: "user",
    resourceId: String(id),
    metadata: { newStatus, previousStatus },
    ipAddress: req.ip,
  });

  res.json({
    id: updated.id,
    status: updated.status,
  });
});

// ─── GET /api/admin/users/pending — list app users with status='pending' ────
router.get("/admin/users/pending", requireAccountOwner, async (req, res): Promise<void> => {
  await ensureUsersListSchema();
  await syncOnboardingRequestsToPendingUsers();

  let rows = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.status, "pending"))
    .orderBy(usersTable.createdAt);
  const actorRole = normalizeRole(req.dbUser!.role);
  if (actorRole !== "global_admin") rows = rows.filter((u) => u.tenantId === req.dbUser!.tenantId && roleRank(actorRole) > roleRank(normalizeRole(u.role)));
  res.json({
    users: rows.map((u) => ({
      id: u.id,
      clerkId: u.clerkId,
      email: u.email ?? undefined,
      firstName: u.firstName ?? undefined,
      lastName: u.lastName ?? undefined,
      contactPhone: u.contactPhone ?? null,
      role: normalizeRole(u.role),
      status: u.status,
      mfaEnabled: u.mfaEnabled,
      isActive: u.isActive,
      createdAt: u.createdAt,
    })),
    total: rows.length,
  });
});

const ApprovalBody = z.object({
  approve: z.boolean(),
  role: RoleValue.optional(),
  tenantId: z.number().int().positive().nullable().optional(),
}).strict();

// ─── PATCH /api/admin/users/:id/approval — single approval flow ─────────────
// approve=true sets status='approved' (+ optional role) and pushes to Clerk.
// approve=false sets status='rejected' and pushes to Clerk.
router.patch("/admin/users/:id/approval", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(raw, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid approval request", code: "INVALID_APPROVAL_REQUEST" });
    return;
  }

  const body = ApprovalBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Invalid approval request", code: "INVALID_APPROVAL_REQUEST" });
    return;
  }
  if (body.data.approve && !isConfiguredAccountOwner(actor)) {
    res.status(403).json({ error: "Configured account owner authorization required", code: "OWNER_AUTH_REQUIRED" });
    return;
  }

  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target) {
    res.status(404).json({ error: "Approval target unavailable", code: "APPROVAL_TARGET_UNAVAILABLE" });
    return;
  }
  if (!canManageUserInTenant(actor, target)) {
    // Keep nonexistent and out-of-scope targets indistinguishable to callers.
    res.status(404).json({ error: "Approval target unavailable", code: "APPROVAL_TARGET_UNAVAILABLE" });
    return;
  }

  // A tenant-scoped administrator may manage users only within the actor's
  // tenant. An explicit destination must not turn that authority into a
  // cross-tenant transfer.
  if (body.data.approve && body.data.tenantId !== undefined) {
    if (normalizeRole(actor.role) !== "global_admin" && body.data.tenantId !== actor.tenantId) {
      res.status(403).json({ error: "Tenant-scoped administrator cannot change the approval tenant", code: "TENANT_SCOPE_REQUIRED" });
      return;
    }
    if (body.data.tenantId !== null) {
      const [destination] = await db.select({ id: tenantsTable.id }).from(tenantsTable).where(eq(tenantsTable.id, body.data.tenantId)).limit(1);
      if (!destination) {
        res.status(404).json({ error: "Approval tenant unavailable", code: "APPROVAL_TENANT_UNAVAILABLE" });
        return;
      }
    }
  }

  const newStatus: "approved" | "rejected" = body.data.approve ? "approved" : "rejected";
  const newRole = body.data.approve && body.data.role ? normalizeRole(body.data.role) : undefined;
  if (newRole && !canAssignRole(actor, target, newRole)) {
    res.status(403).json({ error: "Requested role cannot be assigned", code: "ROLE_ASSIGNMENT_DENIED" });
    return;
  }

  const finalRole = newRole ?? normalizeRole(target.role);
  const finalTenantId = body.data.approve && body.data.tenantId !== undefined ? body.data.tenantId : target.tenantId;
  const alreadyApplied = target.status === newStatus
    && normalizeRole(target.role) === finalRole
    && target.tenantId === finalTenantId
    && (newStatus === "approved"
      ? target.approvedByClerkId === actor.clerkId && !!target.approvedAt
      : target.approvedByClerkId == null && target.approvedAt == null);
  if (alreadyApplied) {
    res.json({ id: target.id, status: target.status, role: normalizeRole(target.role) });
    return;
  }

  const updateSet: Partial<typeof usersTable.$inferInsert> = body.data.approve
    ? { status: newStatus, approvedByClerkId: actor.clerkId, approvedAt: new Date() }
    : { status: newStatus, approvedByClerkId: null, approvedAt: null };
  if (newRole) updateSet.role = newRole;
  if (body.data.approve && body.data.tenantId !== undefined) updateSet.tenantId = body.data.tenantId;

  let updated: typeof usersTable.$inferSelect;
  try {
    updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(usersTable).set(updateSet).where(eq(usersTable.id, id)).returning();
      if (!row) throw new Error("approval_target_changed");
      await tx.insert(auditLogsTable).values({
        actorId: actor.id,
        actorEmail: actor.email ?? "",
        actorRole: actor.role,
        action: body.data.approve ? "APPROVE_USER" : "REJECT_USER",
        tenantId: body.data.approve && body.data.tenantId !== undefined ? body.data.tenantId : target.tenantId,
        resourceType: "user",
        resourceId: String(id),
        metadata: { newStatus, newRole, previousStatus: target.status, previousRole: target.role },
        ipAddress: req.ip ?? null,
      });
      return row;
    });
  } catch {
    // Approval state and its audit record are a single durable database action.
    // A failed audit insert rolls back the status/provenance update as well.
    res.status(500).json({ error: "Approval could not be saved. No account change was confirmed.", code: "APPROVAL_PERSISTENCE_FAILED" });
    return;
  }

  // Push to Clerk publicMetadata so the next sign-in does not re-pend the user.
  if (hasRealClerkUserId(updated.clerkId)) {
    await syncUserToClerk(updated.clerkId, {
      status: newStatus,
      role: newRole ?? normalizeRole(updated.role),
    });
  }

  if (newStatus === "approved" && target.status !== "approved") {
    try {
      await db.insert(notificationsTable).values({
        userId: updated.id,
        type: "account_approved",
        title: "Account Approved",
        message: "Your account has been approved. You can now sign in and start placing orders.",
        isRead: false,
        resourceType: "user",
        resourceId: updated.id,
      });
    } catch (err) {
      logger.error({ err, userId: updated.id }, "Failed to write account approval notification");
    }
  }

  res.json({
    id: updated.id,
    status: updated.status,
    role: normalizeRole(updated.role),
  });
});

// ─── GET /api/admin/users/waitlist — list Clerk waitlist entries ─────────────
router.get("/admin/users/waitlist", requireAccountOwner, async (req, res): Promise<void> => {
  const query = (req.query.q as string | undefined)?.trim() || undefined;
  try {
    await syncOnboardingRequestsToPendingUsers();
    const result = await clerkClient.waitlistEntries.list({
      limit: 100,
      query,
    });
    const emails = result.data.map(e => e.emailAddress?.trim().toLowerCase()).filter((email): email is string => !!email);
    const emailSet = new Set(emails);
    const [users, requests] = emailSet.size > 0
      ? await Promise.all([
          db.select({
            email: usersTable.email,
            firstName: usersTable.firstName,
            lastName: usersTable.lastName,
            contactPhone: usersTable.contactPhone,
          }).from(usersTable),
          db.select({
            contactEmail: onboardingRequestsTable.contactEmail,
            contactName: onboardingRequestsTable.contactName,
            contactPhone: onboardingRequestsTable.contactPhone,
          }).from(onboardingRequestsTable),
        ])
      : [[], []];
    const userByEmail = new Map(users
      .filter(user => user.email && emailSet.has(user.email.toLowerCase()))
      .map(user => [user.email?.toLowerCase(), user]));
    const requestByEmail = new Map(requests
      .filter(request => request.contactEmail && emailSet.has(request.contactEmail.toLowerCase()))
      .map(request => [request.contactEmail?.toLowerCase(), request]));
    res.json({
      entries: result.data.map(e => {
        const emailKey = e.emailAddress?.toLowerCase();
        const user = userByEmail.get(emailKey);
        const request = requestByEmail.get(emailKey);
        return {
          id: e.id,
          emailAddress: e.emailAddress,
          createdAt: e.createdAt,
          status: e.status,
          firstName: user?.firstName ?? request?.contactName ?? null,
          lastName: user?.lastName ?? null,
          contactName: request?.contactName ?? user?.firstName ?? null,
          contactPhone: user?.contactPhone ?? request?.contactPhone ?? null,
        };
      }),
      total: result.totalCount,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to list Clerk waitlist entries");
    res.status(500).json({ error: "Failed to fetch waitlist from Clerk" });
  }
});

const WaitlistInviteBody = z.object({
  role: RoleValue.default("user"),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  // Frontend passes the email it already has so we never hard-fail when
  // the Clerk waitlist API is unavailable (e.g. Restricted mode).
  email: z.string().email().optional(),
});

// Sentinel clerk_id used while a waitlist invite is outstanding (the real
// Clerk user does not yet exist). The webhook for `user.created` upgrades
// this row by matching on email and replacing the sentinel with the real id.
function pendingInviteSentinel(waitlistEntryId: string): string {
  return `pending_invite:${waitlistEntryId}`;
}

// ─── POST /api/admin/users/waitlist/:id/invite ────────────────────────────────
// Body: { role, firstName?, lastName? }
// Invites stay pending until the configured owner explicitly approves:
//   1. Send Clerk waitlist invite (so they get the sign-up email).
//   2. Pre-create a `users` row with status='pending' and the picked role,
//      using a sentinel clerkId tied to the waitlist entry. The webhook for
//      `user.created` will swap the sentinel for the real Clerk id once the
//      person actually accepts the invite and signs up.
router.post("/admin/users/waitlist/:id/invite", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const actor = req.dbUser!;
  const id = String(req.params.id ?? "");
  if (!id) { res.status(400).json({ error: "Missing waitlist entry id" }); return; }

  const body = WaitlistInviteBody.safeParse(req.body ?? {});
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  const { role, email: bodyEmail } = body.data;
  let { firstName, lastName } = body.data;

  // Pre-fetch email from the waitlist list so we have it even if the Clerk
  // invite call fails (e.g. entry already processed, Clerk not in Waitlist
  // mode, or the user has already signed up via a direct invite link).
  // The frontend also sends the email it already has as a reliable fallback.
  let prefetchedEmail: string | null = bodyEmail ?? null;
  try {
    const list = await clerkClient.waitlistEntries.list({ limit: 500 });
    const found = list.data.find((e) => e.id === id);
    if (found) prefetchedEmail = found.emailAddress;
  } catch {
    // best-effort — continue even if the list call fails (bodyEmail is the fallback)
  }

  let entry: { id: string; status: string; emailAddress: string };
  let clerkInviteFailed = false;
  try {
    // The Clerk SDK does not expose getById for waitlist entries; the invite
    // call returns the canonical entry shape (and is idempotent thanks to
    // ignoreExisting), so a single call is enough to get the email + status.
    const invited = await clerkClient.waitlistEntries.invite(id, { ignoreExisting: true });
    entry = {
      id: invited.id,
      status: invited.status,
      emailAddress: invited.emailAddress,
    };
  } catch (err) {
    req.log.error({ err, waitlistId: id }, "Clerk waitlist invite failed — retaining a pending database invitation");
    // If we have no email at all we genuinely cannot proceed
    if (!prefetchedEmail) {
      res.status(500).json({ error: "Failed to invite user from waitlist and could not determine their email. If this user has already signed up, find them in the Platform Users tab and approve them there instead." });
      return;
    }
    // Preserve the invitation as pending when Clerk cannot send it. A later
    // sign-in or manual approval must not turn this fallback into approval.
    clerkInviteFailed = true;
    entry = { id, status: "clerk_invite_skipped", emailAddress: prefetchedEmail };
  }

  const sentinelClerkId = pendingInviteSentinel(entry.id);
  const email = entry.emailAddress;

  if (email && (!firstName || !lastName)) {
    try {
      const [request] = await db
        .select({
          contactName: onboardingRequestsTable.contactName,
          contactPhone: onboardingRequestsTable.contactPhone,
        })
        .from(onboardingRequestsTable)
        .where(sql`lower(${onboardingRequestsTable.contactEmail}) = lower(${email})`)
        .limit(1);
      if (request?.contactName) {
        const parts = request.contactName.trim().split(/\s+/).filter(Boolean);
        firstName = firstName || request.contactName.trim();
        lastName = lastName || (parts.length > 1 ? parts.slice(1).join(" ") : undefined);
      }
    } catch (err) {
      req.log.warn({ err, email }, "Could not enrich waitlist invite name from onboarding request");
    }
  }

  // Reconcile against any existing real (non-sentinel) user row for this
  // email. If one exists, the person already has a Clerk account — skip the
  // sentinel and keep that row pending with the selected role. This prevents
  // stale orphan sentinel rows that would never be upgraded (because no
  // future `user.created` webhook will fire).
  let existingReal: typeof usersTable.$inferSelect | undefined;
  if (email) {
    // Case-insensitive email match — see webhooks.ts for the rationale.
    const realRows = await db
      .select()
      .from(usersTable)
      .where(
        and(
          sql`lower(${usersTable.email}) = lower(${email})`,
          ne(usersTable.clerkId, sentinelClerkId),
        ),
      );
    existingReal = realRows.find((r) => !r.clerkId.startsWith("pending_invite:"));
  }

  let userRowCreated = false;
  let promotedExisting = false;
  try {
    if (existingReal) {
      await db
        .update(usersTable)
        .set({
          role,
          status: "pending",
          approvedByClerkId: null,
          approvedAt: null,
          firstName: firstName ?? existingReal.firstName ?? undefined,
          lastName: lastName ?? existingReal.lastName ?? undefined,
          updatedAt: new Date(),
        })
        .where(eq(usersTable.id, existingReal.id))
        .returning();
      promotedExisting = true;
      // Also push the new state into Clerk so the existing account reflects
      // the admin's decision immediately on next sign-in.
      if (hasRealClerkUserId(existingReal.clerkId)) {
        await syncUserToClerk(existingReal.clerkId, { status: "pending", role });
      }
    } else {
      await db
        .insert(usersTable)
        .values({
          clerkId: sentinelClerkId,
          email,
          firstName: firstName ?? undefined,
          lastName: lastName ?? undefined,
          role,
          status: "pending",
          approvedByClerkId: null,
          approvedAt: null,
        })
        .onConflictDoUpdate({
          target: usersTable.clerkId,
          set: {
            email,
            firstName: firstName ?? undefined,
            lastName: lastName ?? undefined,
            role,
            status: "pending",
            approvedByClerkId: null,
            approvedAt: null,
            updatedAt: new Date(),
          },
        });
      userRowCreated = true;
    }
  } catch (err) {
    req.log.error({ err, waitlistId: id }, "Failed to pre-create users row for waitlist invite");
    res.status(500).json({ error: "Invite sent but failed to create user record" });
    return;
  }

  await writeAuditLog({
    actorId: actor.id,
    actorEmail: actor.email,
    actorRole: actor.role,
    action: "INVITE_WAITLIST_USER",
    resourceType: "user",
    resourceId: sentinelClerkId,
    metadata: { waitlistEntryId: entry.id, email, role, firstName, lastName },
    ipAddress: req.ip,
  });

  res.json({
    id: entry.id,
    status: entry.status,
    email,
    role,
    userRowCreated,
    promotedExisting,
    clerkInviteFailed,
  });
});

// ─── POST /api/admin/users/waitlist/:id/reject ────────────────────────────────
router.post("/admin/users/waitlist/:id/reject", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const id = String(req.params.id ?? "");
  if (!id) { res.status(400).json({ error: "Missing waitlist entry id" }); return; }
  try {
    const entry = await clerkClient.waitlistEntries.reject(id);
    res.json({ id: entry.id, status: entry.status });
  } catch (err) {
    // Clerk may not be in Waitlist mode, or the entry is already processed.
    // Either way the admin's intent is fulfilled — return success gracefully.
    req.log.warn({ err, waitlistId: id }, "Clerk waitlist reject failed — returning success anyway");
    res.json({ id, status: "rejected", clerkRejectFailed: true });
  }
});


const GlobalAdminCreateUserBody = z.object({
  email: z.string().email(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  role: RoleValue.default("user"),
  tenantId: z.number().int().positive().nullable().optional(),
}).strict();
const GlobalAdminPatchUserBody = z.object({
  firstName: z.string().trim().max(100).nullable().optional(),
  lastName: z.string().trim().max(100).nullable().optional(),
  contactPhone: z.string().trim().max(30).nullable().optional(),
  role: RoleValue.optional(),
  tenantId: z.number().int().positive().nullable().optional(),
  status: z.enum(["pending", "approved", "rejected", "deactivated", "suspended"]).optional(),
  isActive: z.boolean().optional(),
}).strict();

router.get("/admin/users/all", requireAccountOwner, async (req, res): Promise<void> => {
  await ensureUsersListSchema();
  await ensureProvisioningSchema();
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50), 1), 100);
  const offset = Math.max(Number(req.query.offset ?? 0), 0);
  const q = String(req.query.q ?? "").trim().toLowerCase();
  let rows = await db.select().from(usersTable).orderBy(usersTable.createdAt);
  if (q) rows = rows.filter((u) => `${u.email ?? ""} ${u.firstName ?? ""} ${u.lastName ?? ""}`.toLowerCase().includes(q));
  const total = rows.length;
  res.json({ users: rows.slice(offset, offset + limit).map((u) => ({ ...serializeUser(u), tenantId: u.tenantId, identityStatus: u.identityStatus, provisioningStatus: u.provisioningStatus, provisioningError: u.provisioningError })), total, limit, offset });
});

router.post("/admin/users", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const body = GlobalAdminCreateUserBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }
  const actor = req.dbUser!;
  const normalizedEmail = normalizeEmail(body.data.email);
  try {
    const invite = await clerkClient.invitations.createInvitation({ emailAddress: body.data.email, ignoreExisting: true, publicMetadata: { role: body.data.role, status: "pending" } });
    const [created] = await db.insert(usersTable).values({ clerkId: `pending_invite:${invite.id}`, email: body.data.email, normalizedEmail, firstName: body.data.firstName, lastName: body.data.lastName, role: body.data.role, tenantId: body.data.tenantId ?? null, status: "pending", approvedByClerkId: null, approvedAt: null, isActive: true, identityStatus: "invited", provisioningStatus: "pending" }).returning();
    await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "GLOBAL_ADMIN_CREATE_INVITE_USER", tenantId: body.data.tenantId ?? null, resourceType: "user", resourceId: String(created.id), metadata: { role: body.data.role }, ipAddress: req.ip });
    res.status(201).json({ user: serializeUser(created), invitationId: invite.id });
  } catch (err) {
    logger.error({ err }, "Global admin user invitation failed");
    res.status(502).json({ error: "Identity provider invitation failed" });
  }
});

router.patch("/admin/users/:id", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const body = GlobalAdminPatchUserBody.safeParse(req.body);
  if (!Number.isInteger(id) || !body.success) { res.status(400).json({ error: body.success ? "Invalid user id" : body.error.message }); return; }
  const actor = req.dbUser!;
  if (body.data.status === "approved") { res.status(400).json({ error: "Use the owner approval endpoint to approve accounts" }); return; }
  if (actor.id === id && body.data.role && roleRank(body.data.role) > roleRank(normalizeRole(actor.role))) { res.status(403).json({ error: "Forbidden: cannot self-escalate" }); return; }
  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target) { res.status(404).json({ error: "User not found" }); return; }
  const updates = { ...body.data, status: body.data.status === "suspended" ? "deactivated" : body.data.status, updatedAt: new Date() } as Partial<typeof usersTable.$inferInsert>;
  const [updated] = await db.update(usersTable).set(updates).where(eq(usersTable.id, id)).returning();
  if (updated && hasRealClerkUserId(updated.clerkId)) await syncUserToClerk(updated.clerkId, { role: updated.role, status: updated.status as never });
  await writeAuditLog({ actorId: actor.id, actorEmail: actor.email, actorRole: actor.role, action: "GLOBAL_ADMIN_UPDATE_USER", tenantId: updated.tenantId, resourceType: "user", resourceId: String(id), metadata: { fields: Object.keys(body.data) }, ipAddress: req.ip });
  res.json({ user: serializeUser(updated) });
});

router.post("/admin/users/:id/reconcile", requireAccountOwner, requireRecentOwnerAuth, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const [target] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target) { res.status(404).json({ error: "User not found" }); return; }
  if (!hasRealClerkUserId(target.clerkId)) { res.status(409).json({ error: "Identity missing; resend invitation or create identity first" }); return; }
  const result = await fetchAndProvisionClerkUser(target.clerkId, "global_admin_reconcile");
  res.status(result.status === "failed" ? 500 : 200).json(result);
});

export default router;
