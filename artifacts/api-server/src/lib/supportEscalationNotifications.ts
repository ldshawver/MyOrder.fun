import pg from "pg";
import { defaultHasPermission } from "./roles";
import { sendPwaPushToUser } from "./pwaPushSender";
import { sendStaffSms, verifyClerkSmsContact } from "./orderNotifications";
import { logger } from "./logger";

const { Pool } = pg;
const POLL_MS = 2_000;

type Job = { id: string; tenant_id: number; thread_id: string; recipient_user_id: number; channel: "push" | "sms"; attempts: number };
type Recipient = { id: number; clerk_id: string; role: string; status: string | null; is_active: boolean | null; contact_phone: string | null; notification_preferences: unknown };

/** A narrow extension point for hardware/audible alerts. It is intentionally
 * invoked after durable queueing and must not affect ownership or delivery. */
export type SupportEscalationEventHook = (event: { threadId: string; tenantId: number; recipientUserId: number; channel: "push" | "sms" }) => Promise<void> | void;
let eventHook: SupportEscalationEventHook | undefined;
export function setSupportEscalationEventHook(hook: SupportEscalationEventHook | undefined) { eventHook = hook; }

async function finish(pool: pg.Pool, job: Job, state: "succeeded" | "skipped" | "cancelled" | "uncertain" | "failed", reference?: string) {
  await pool.query("UPDATE support_escalation_jobs SET state=$2,provider_reference=$3,updated_at=now() WHERE id=$1 AND state='processing'", [job.id, state, reference ?? null]);
}

export async function processOneSupportEscalation(pool: pg.Pool): Promise<boolean> {
  const claimed = await pool.query<Job>(`UPDATE support_escalation_jobs SET state='processing',attempts=attempts+1,updated_at=now()
    WHERE id=(SELECT j.id FROM support_escalation_jobs j JOIN support_threads t ON t.id=j.thread_id AND t.tenant_id=j.tenant_id
      WHERE j.state='queued' AND j.next_attempt_at<=now() AND t.state='queued'
      ORDER BY j.next_attempt_at,j.id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`);
  const job = claimed.rows[0];
  if (!job) return false;
  try {
    const recipient = (await pool.query<Recipient>(`SELECT u.id,u.clerk_id,u.role,u.status,u.is_active,u.contact_phone,u.notification_preferences
      FROM support_escalation_jobs j JOIN support_threads t ON t.id=j.thread_id AND t.tenant_id=j.tenant_id
      JOIN lab_tech_shifts s ON s.id=j.recipient_shift_id AND s.tenant_id=j.tenant_id AND s.tech_id=j.recipient_user_id
      JOIN users u ON u.id=s.tech_id AND u.tenant_id=s.tenant_id
      WHERE j.id=$1 AND j.state='processing' AND t.state='queued' AND s.status='active' AND s.clocked_out_at IS NULL
        AND s.box_assignment_id IN ('sales-box-1','sales-box-2') FOR SHARE`, [job.id])).rows[0];
    if (!recipient || !recipient.is_active || recipient.status !== "approved" || !defaultHasPermission(recipient.role, "queue.claim")) {
      await finish(pool, job, "skipped"); return true;
    }
    if (job.channel === "push") {
      const prefs = recipient.notification_preferences as Record<string, unknown> | null;
      if (prefs?.inAppAlerts === false) { await finish(pool, job, "skipped"); return true; }
      const result = await sendPwaPushToUser({ tenantId: job.tenant_id, userId: recipient.id, payload: {
        type: "system", title: "Customer needs help", body: "A Zappy conversation is waiting for a CSR.", url: "/orders", tag: `support-${job.thread_id}`,
      } });
      await finish(pool, job, result.sent > 0 ? "succeeded" : result.failed ? "uncertain" : "skipped");
    } else {
      const prefs = recipient.notification_preferences as Record<string, unknown> | null;
      if (process.env.SMS_ENABLED !== "true" || prefs?.smsTexts !== true || !recipient.contact_phone || !await verifyClerkSmsContact(recipient.clerk_id, recipient.contact_phone)) {
        await finish(pool, job, "skipped"); return true;
      }
      const reference = await sendStaffSms(recipient.contact_phone, "A MyOrder.fun customer support chat is still waiting. Open Orders to claim it.");
      await finish(pool, job, "succeeded", reference);
    }
    await eventHook?.({ threadId: job.thread_id, tenantId: job.tenant_id, recipientUserId: job.recipient_user_id, channel: job.channel });
  } catch {
    // Network dispatch can be ambiguous. Do not retry a potentially delivered
    // notification; the second independent channel remains separately queued.
    await finish(pool, job, "uncertain");
  }
  return true;
}

let timer: NodeJS.Timeout | null = null;
export function startSupportEscalationWorker() {
  if (process.env.ORDER_NOTIFICATION_WORKER_ENABLED !== "1" || timer) return;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ...(process.env.DB_SSL === "false" ? { ssl: false } : {}) });
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { for (let i = 0; i < 10; i++) if (!await processOneSupportEscalation(pool)) break; }
    catch { logger.warn({ event: "support_escalation_worker_failure" }); }
    finally { running = false; }
  }, POLL_MS);
  timer.unref();
}
