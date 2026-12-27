import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { createHash, randomUUID } from "node:crypto";
import { localTimeCandidates } from "./pickupScheduling";

export const DEFAULT_CONCIERGE_STEPS = [
  { emoji: "👋", title: "Order assistance", body: "I am your order assistant concierge. MyOrder.fun supports a privacy-first shopping experience with server-side validation, audit logging, and secure order-processing workflows that limit unnecessary exposure of customer information.", cta: "Continue" },
  { emoji: "🔒", title: "Privacy and payment care", body: "Customer information is used only for account support, payment processing, inventory accuracy, order fulfillment, and service communications. Please review your cart and payment details carefully before submitting an order.", cta: "Understood" },
  { emoji: "✅", title: "Responsible ordering", body: "By continuing, you agree to provide accurate information, follow applicable policies, and use this service only for lawful purchases and standard order-processing communications.", cta: "I agree" },
];

export const conciergeStepSchema = z.object({
  emoji: z.string().trim().min(1).max(16),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(1000),
  cta: z.string().trim().min(1).max(80),
}).strict();
export const conciergeStepsSchema = z.array(conciergeStepSchema).min(1).max(8);
export type IntroStep = z.infer<typeof conciergeStepSchema>;
const PROHIBITED_CONCIERGE_LANGUAGE = [
  /illegal\s+substances?/i, /law[-\s]?enforcement/i, /avoid(?:ing)?\s+(?:police|detection|attention)/i,
  /encrypted\s+(?:buyer|communication|network|channel)/i, /meetups?/i, /purity|high-purity/i,
  /confidential\s+(?:transaction|meeting|meetup|spot)/i, /substance/i, /restock/i, /vouching/i, /rival parties/i,
];
export function containsProhibitedConciergeLanguage(steps: IntroStep[]): boolean {
  return PROHIBITED_CONCIERGE_LANGUAGE.some(pattern => pattern.test(steps.map(step => `${step.title} ${step.body} ${step.cta}`).join("\n")));
}
export function parseSteps(raw: string | null | undefined): IntroStep[] {
  if (raw) try {
    const parsed = conciergeStepsSchema.safeParse(JSON.parse(raw));
    if (parsed.success && !containsProhibitedConciergeLanguage(parsed.data)) return parsed.data;
  } catch { /* fall back for absent/corrupted historical draft only */ }
  return DEFAULT_CONCIERGE_STEPS;
}

export const campaignInputSchema = z.object({
  requestId: z.string().uuid(),
  kind: z.enum(["intro", "announcement"]),
  startsLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  endsLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).nullable(),
  repeatCount: z.union([z.literal(1), z.literal(2), z.literal(3), z.null()]),
  // Intro snapshots come from the saved draft, not a stale editor buffer.
  introDraft: conciergeStepsSchema.optional(),
  announcement: conciergeStepSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.kind === "intro" && (value.repeatCount === null || value.announcement !== undefined || !value.introDraft)) ctx.addIssue({code:"custom", message:"Intro requires one, two, or three logins."});
  if (value.kind === "announcement" && (!value.announcement || !value.endsLocal || value.introDraft!==undefined)) ctx.addIssue({code:"custom", message:"Announcement needs text and an ending time."});
});

export function resolveCampaignLocalTime(local: string, timezone: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return null;
  try {
    const [date, time] = local.split("T");
    const candidates = localTimeCandidates(date!, time!, timezone);
    return candidates.length === 1 ? candidates[0]! : null;
  } catch { return null; }
}

export type Campaign = {
  id: string; kind: "intro" | "announcement"; steps: IntroStep[]; startsAt: string; endsAt: string | null;
  repeatCount: number | null; cancelledAt: string | null; createdAt: string;
};

function rows<T>(result: unknown): T[] { return Array.isArray(result) ? result as T[] : ((result as { rows?: T[] })?.rows ?? []); }

export function hashSession(sessionId: string): string { return createHash("sha256").update("zappy-campaign-session:").update(sessionId).digest("hex"); }

export async function listCampaigns(tenantId: number): Promise<Campaign[]> {
  return rows(await db.execute(sql`
    SELECT id, kind, steps, starts_at AS "startsAt", ends_at AS "endsAt", repeat_count AS "repeatCount",
      cancelled_at AS "cancelledAt", created_at AS "createdAt"
    FROM zappy_campaigns WHERE tenant_id=${tenantId}
    ORDER BY created_at DESC,id DESC LIMIT 100
  `));
}

export async function createCampaign(input: {
  campaignId?:string; tenantId: number; actorId: number; kind: Campaign["kind"]; steps: IntroStep[];
  startsAt: Date; endsAt: Date | null; repeatCount: number | null;
}): Promise<Campaign | undefined> {
  const { tenantId, actorId, kind, steps, startsAt, endsAt, repeatCount } = input;
  const id=input.campaignId??randomUUID();
  const inserted=rows<Campaign>(await db.execute(sql`
    INSERT INTO zappy_campaigns (id,tenant_id,kind,steps,starts_at,ends_at,repeat_count,created_by_user_id)
    VALUES (${id}::uuid,${tenantId},${kind},${JSON.stringify(steps)}::jsonb,${startsAt.toISOString()}::timestamptz,${endsAt?.toISOString() ?? null}::timestamptz,${repeatCount},${actorId})
    ON CONFLICT (id) DO NOTHING
    RETURNING id,kind,steps,starts_at AS "startsAt",ends_at AS "endsAt",repeat_count AS "repeatCount",cancelled_at AS "cancelledAt",created_at AS "createdAt"
  `))[0];
  if(inserted)return inserted;
  // Network retries reuse the immutable campaign ID; do not create another
  // broadcast or return a campaign belonging to another tenant/actor.
  return rows<Campaign>(await db.execute(sql`
    SELECT id,kind,steps,starts_at AS "startsAt",ends_at AS "endsAt",repeat_count AS "repeatCount",cancelled_at AS "cancelledAt",created_at AS "createdAt"
    FROM zappy_campaigns
    WHERE id=${id}::uuid AND tenant_id=${tenantId} AND created_by_user_id=${actorId} AND kind=${kind}
      AND steps=${JSON.stringify(steps)}::jsonb AND starts_at=${startsAt.toISOString()}::timestamptz
      AND ends_at IS NOT DISTINCT FROM ${endsAt?.toISOString()??null}::timestamptz
      AND repeat_count IS NOT DISTINCT FROM ${repeatCount}::integer
  `))[0];
}

export async function cancelCampaign(tenantId: number, campaignId: string): Promise<boolean> {
  return rows(await db.execute(sql`
    UPDATE zappy_campaigns SET cancelled_at=COALESCE(cancelled_at,now())
    WHERE tenant_id=${tenantId} AND id=${campaignId}::uuid RETURNING id
  `)).length === 1;
}

/** Claim at most one campaign per request. A user-row lock serializes all
 * devices and tabs for this account; the DB primary key guards session replay.
 * Session creation is server-verified, never a browser-supplied login flag.
 * Claim is the impression boundary, so refresh/HTTP replay cannot spend a
 * second view (even when the initial network response is lost).
 */
export async function claimCampaign(tenantId: number, userId: number, sessionHash: string, loginAt: Date): Promise<Campaign | null> {
  return db.transaction(async tx => {
    const member = rows(await tx.execute(sql`
      SELECT id FROM users WHERE id=${userId} AND tenant_id=${tenantId} AND status='approved' AND is_active=true FOR UPDATE
    `));
    if (!member.length) return null;
    const candidate = rows<Campaign>(await tx.execute(sql`
      SELECT c.id,c.kind,c.steps,c.starts_at AS "startsAt",c.ends_at AS "endsAt",c.repeat_count AS "repeatCount",
        c.cancelled_at AS "cancelledAt",c.created_at AS "createdAt"
      FROM zappy_campaigns c
      LEFT JOIN zappy_campaign_recipients r ON r.tenant_id=c.tenant_id AND r.campaign_id=c.id AND r.user_id=${userId}
      WHERE c.tenant_id=${tenantId} AND c.cancelled_at IS NULL
        AND c.starts_at<=now() AND c.created_at<=${loginAt.toISOString()}::timestamptz AND c.starts_at<=${loginAt.toISOString()}::timestamptz
        AND (c.ends_at IS NULL OR c.ends_at>now())
        AND r.acknowledged_at IS NULL AND (c.repeat_count IS NULL OR COALESCE(r.show_count,0)<c.repeat_count)
        AND NOT EXISTS (SELECT 1 FROM zappy_campaign_impressions i WHERE i.tenant_id=c.tenant_id AND i.campaign_id=c.id
          AND i.user_id=${userId} AND i.session_hash=${sessionHash})
        AND (c.kind='announcement' OR c.id=(
          SELECT newer.id FROM zappy_campaigns newer WHERE newer.tenant_id=c.tenant_id AND newer.kind='intro' AND newer.starts_at<=now()
            AND (newer.cancelled_at IS NULL OR newer.cancelled_at>=newer.starts_at)
          ORDER BY newer.starts_at DESC,newer.created_at DESC,newer.id DESC LIMIT 1))
      ORDER BY CASE WHEN c.kind='announcement' THEN 0 ELSE 1 END,c.starts_at,c.created_at,c.id LIMIT 1 FOR UPDATE OF c
    `))[0];
    if (!candidate) return null;
    const parsed = conciergeStepsSchema.safeParse(candidate.steps);
    if (!parsed.success || containsProhibitedConciergeLanguage(parsed.data)) return null;
    await tx.execute(sql`
      INSERT INTO zappy_campaign_recipients(tenant_id,campaign_id,user_id)
      VALUES (${tenantId},${candidate.id}::uuid,${userId})
      ON CONFLICT (tenant_id,campaign_id,user_id) DO NOTHING
    `);
    const inserted = rows(await tx.execute(sql`
      INSERT INTO zappy_campaign_impressions(tenant_id,campaign_id,user_id,session_hash)
      VALUES (${tenantId},${candidate.id}::uuid,${userId},${sessionHash})
      ON CONFLICT DO NOTHING RETURNING campaign_id
    `));
    if (!inserted.length) return null;
    await tx.execute(sql`
      UPDATE zappy_campaign_recipients SET show_count=show_count+1
      WHERE tenant_id=${tenantId} AND campaign_id=${candidate.id}::uuid AND user_id=${userId}
    `);
    return { ...candidate, steps: parsed.data };
  });
}

export async function acknowledgeCampaign(tenantId: number, userId: number, campaignId: string): Promise<boolean> {
  return db.transaction(async tx => {
    const member = rows(await tx.execute(sql`
      SELECT id FROM users WHERE id=${userId} AND tenant_id=${tenantId} AND status='approved' AND is_active=true FOR UPDATE
    `));
    if (!member.length) return false;
    const changed = rows(await tx.execute(sql`
      UPDATE zappy_campaign_recipients r SET acknowledged_at=COALESCE(r.acknowledged_at,now())
      FROM zappy_campaigns c
      WHERE r.tenant_id=${tenantId} AND r.user_id=${userId} AND r.campaign_id=${campaignId}::uuid
        AND c.tenant_id=r.tenant_id AND c.id=r.campaign_id AND c.kind='announcement' AND r.show_count>0
      RETURNING r.campaign_id
    `));
    return changed.length === 1;
  });
}
