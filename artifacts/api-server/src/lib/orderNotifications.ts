import { createHash, createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "./logger";
import { clerkClient } from "@clerk/express";
import { defaultHasPermission } from "./roles";
import { sendPwaPushToUser, type PwaPushPayload } from "./pwaPushSender";

const { Pool } = pg;
const DEVICE_ALIAS = "MyOrder.fun";
const MAX_ATTEMPTS = 5;
const POLL_MS = 2_000;
const IO_TIMEOUT_MS = 8_000;
const CLAIM_ALERT_DELAY_SECONDS = 120;

type SqlExecutor = { execute: (query: SQL) => Promise<unknown> };
export async function enqueueOrderCreated(tx: SqlExecutor, tenantId: number, orderId: number, createdAt: Date, scheduledPickupAt?: Date): Promise<void> {
  const inserted = await tx.execute(sql`INSERT INTO order_notification_events (tenant_id,order_id,event_type)
    VALUES (${tenantId},${orderId},'ORDER_CREATED') ON CONFLICT DO NOTHING RETURNING id`);
  const event = (Array.isArray(inserted) ? inserted : (inserted as { rows?: Array<{ id: string }> }).rows ?? [])[0] as { id: string } | undefined;
  if (!event) return;
  const lightDueAt = new Date(Math.max(createdAt.getTime(), (scheduledPickupAt?.getTime() ?? 0) - 30 * 60_000));
  await tx.execute(sql`INSERT INTO order_notification_jobs (tenant_id,event_id,order_id,notification_type,next_attempt_at)
    VALUES (${tenantId},${event.id},${orderId},'tuya_on',${lightDueAt.toISOString()}::timestamptz)
    ON CONFLICT DO NOTHING`);
  // Capture the original routed shift/recipient; a later reassignment or shift
  // must never inherit a stale alert. No backfill of pre-release events.
  await tx.execute(sql`INSERT INTO order_notification_jobs
    (tenant_id,event_id,order_id,notification_type,state,next_attempt_at,recipient_user_id,recipient_shift_id)
    SELECT o.tenant_id,${event.id},o.id,kind,'claim_queued',
      CASE WHEN kind='csr_claim_sms' THEN now()+(${CLAIM_ALERT_DELAY_SECONDS} * interval '1 second') ELSE now() END,
      o.assigned_csr_user_id,o.assigned_shift_id
    FROM orders o JOIN lab_tech_shifts s ON s.tenant_id=o.tenant_id AND s.id=o.assigned_shift_id AND s.tech_id=o.assigned_csr_user_id
    JOIN users u ON u.tenant_id=o.tenant_id AND u.id=o.assigned_csr_user_id
    CROSS JOIN (VALUES ('csr_claim_push'),('csr_claim_sms')) AS kinds(kind)
    WHERE o.tenant_id=${tenantId} AND o.id=${orderId} AND o.routed_to='csr_shift'
      AND o.accepted_at IS NULL AND o.fulfillment_status='submitted'
      AND o.status IN ('pending','submitted','confirmed')
      AND (o.payment_status='paid' OR (o.payment_status='unpaid' AND o.payment_method='cash' AND COALESCE(o.selected_payment_method,'cash')='cash'))
      AND s.status='active' AND s.clocked_out_at IS NULL AND s.box_assignment_id IN ('sales-box-1','sales-box-2')
      AND u.is_active=true AND u.status='approved'
    ON CONFLICT DO NOTHING`);
  // A future order must not extend the deadline of a currently lit alert.
  if (lightDueAt > createdAt) return;
  await tx.execute(sql`INSERT INTO order_light_alerts (tenant_id,off_at,generation)
    SELECT ${tenantId},${createdAt}::timestamptz + (s.alert_duration_seconds * interval '1 second'),1
    FROM order_notification_settings s WHERE s.tenant_id=${tenantId} AND s.light_enabled=true
    ON CONFLICT (tenant_id) DO UPDATE SET
      off_at=GREATEST(COALESCE(order_light_alerts.off_at,'-infinity'::timestamptz),EXCLUDED.off_at),
      generation=order_light_alerts.generation+1,updated_at=now()`);
}

type Job = { id: string; tenant_id: number; order_id: number; event_id: string; notification_type: "tuya_on" | "staff_sms" | "csr_claim_push" | "csr_claim_sms"; attempts: number; recipient_user_id: number | null; recipient_shift_id: number | null };
type Recipient = { id: number; clerk_id: string; tenant_id: number | null; role: string; status: string | null; is_active: boolean | null; contact_phone: string | null; notification_preferences: unknown };
type Config = { light_enabled: boolean; sms_enabled: boolean; alert_duration_seconds: number; general_assignee_user_id: number | null; general_fallback_user_id: number | null };
export type NotificationProviders = {
  light: (on: boolean) => Promise<void>;
  sms: (phone: string, body: string) => Promise<string>;
  verifySmsContact?: (clerkId: string, phone: string) => Promise<boolean>;
  push?: (input: { tenantId: number; userId: number; payload: PwaPushPayload }) => Promise<{ attempted: number; sent: number; failed: number; skipped: boolean }>;
};

export class NotificationFailure extends Error {
  constructor(readonly classification: "configuration" | "permanent" | "transient" | "uncertain") { super(classification); }
}

export const maskPhone = (value: string) => `***-***-${value.replace(/\D/g, "").slice(-4)}`;
const retryDelay = (attempt: number) => Math.min(300_000, 1_000 * 2 ** Math.min(attempt, 8));
const eligible = (user: Recipient, tenantId: number) =>
  user.tenant_id === tenantId && user.is_active === true && user.status === "approved" &&
  defaultHasPermission(user.role, "queue.claim") &&
  typeof user.contact_phone === "string" && /^\+[1-9]\d{7,14}$/.test(user.contact_phone) &&
  !!user.notification_preferences && typeof user.notification_preferences === "object" &&
  (user.notification_preferences as Record<string, unknown>).smsTexts === true;

// A profile contact number is self-editable. Require matching verified
// Clerk ownership before sending a staff SMS, never use unverified contacts.
export async function verifyClerkSmsContact(clerkId: string, phone: string): Promise<boolean> {
  if (!clerkId.startsWith("user_")) return false;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const user = await Promise.race([
      clerkClient.users.getUser(clerkId),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 5_000); timeout.unref(); }),
    ]);
    return user?.id === clerkId && user.phoneNumbers.some(number => number.phoneNumber === phone && number.verification?.status === "verified");
  } catch { return false; }
  finally { if (timeout) clearTimeout(timeout); }
}

// The only device identity used by this client is the server-managed ID; IPs
// and customer-supplied values never enter this path.
export async function sendTuyaSwitch(on: boolean): Promise<void> {
  const clientId = process.env.TUYA_CLIENT_ID;
  const secret = process.env.TUYA_CLIENT_SECRET;
  const deviceId = process.env.TUYA_DEVICE_ID;
  const regionUrl = process.env.TUYA_API_BASE_URL;
  const code = process.env.TUYA_SWITCH_CODE || "switch_1";
  if (!clientId || !secret || !deviceId || !regionUrl) throw new NotificationFailure("configuration");
  const base = new URL(regionUrl);
  if (base.protocol !== "https:" || base.pathname !== "/" || base.search || base.hash ||
      !["openapi.tuyaus.com", "openapi.tuyaeu.com", "openapi.tuyain.com", "openapi.tuyacn.com", "openapi-ueaz.tuyaus.com", "openapi-weaz.tuyaeu.com"].includes(base.hostname)) {
    throw new NotificationFailure("configuration");
  }
  const signedRequest = async (method: "GET" | "POST", path: string, token?: string, body?: string) => {
    const timestamp = String(Date.now());
    const nonce = randomUUID().replaceAll("-", "");
    const contentHash = createHash("sha256").update(body ?? "").digest("hex");
    const stringToSign = `${method}\n${contentHash}\n\n${path}`;
    const signature = createHmac("sha256", secret).update(`${clientId}${token ?? ""}${timestamp}${nonce}${stringToSign}`).digest("hex").toUpperCase();
    let response: Response;
    try {
      response = await fetch(new URL(path, base), { method, body, signal: AbortSignal.timeout(IO_TIMEOUT_MS), headers: {
        client_id: clientId, t: timestamp, nonce, sign: signature, sign_method: "HMAC-SHA256",
        ...(token ? { access_token: token } : {}), ...(body ? { "Content-Type": "application/json" } : {}),
      } });
    } catch { throw new NotificationFailure("transient"); }
    if (!response.ok) throw new NotificationFailure(response.status >= 500 || response.status === 429 ? "transient" : "permanent");
    const data = await response.json() as { success?: boolean; result?: unknown };
    if (data.success !== true) throw new NotificationFailure("permanent");
    return data;
  };
  const auth = await signedRequest("GET", "/v1.0/token?grant_type=1");
  const token = (auth.result as { access_token?: string } | null)?.access_token;
  if (!token) throw new NotificationFailure("permanent");
  const body = JSON.stringify({ commands: [{ code, value: on }] });
  const result = await signedRequest("POST", `/v1.0/iot-03/devices/${encodeURIComponent(deviceId)}/commands`, token, body);
  if (result.result !== true) throw new NotificationFailure("permanent");
}

export async function sendStaffSms(phone: string, body: string): Promise<string> {
  const account = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_NUMBER;
  if (!account || !token || !from) throw new NotificationFailure("configuration");
  const form = new URLSearchParams({ To: phone, From: from, Body: body });
  let response: Response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account)}/Messages.json`, {
      method: "POST", body: form, signal: AbortSignal.timeout(IO_TIMEOUT_MS),
      headers: { Authorization: `Basic ${Buffer.from(`${account}:${token}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    });
  } catch { throw new NotificationFailure("uncertain"); }
  if (!response.ok) throw new NotificationFailure(response.status === 429 ? "transient" : response.status >= 500 ? "uncertain" : "permanent");
  const data = await response.json() as { sid?: string };
  if (!data.sid) throw new NotificationFailure("uncertain");
  return data.sid;
}

async function finishJob(pool: pg.Pool | pg.PoolClient, job: Job, state: string, failureClass?: string, recipient?: Recipient, providerReference?: string) {
  const persistedState = state === "queued" && job.notification_type.startsWith("csr_claim_") ? "claim_queued" : state;
  await pool.query(`UPDATE order_notification_jobs SET state=$2,failure_class=$3,recipient_user_id=COALESCE($4,recipient_user_id),masked_destination=$5,provider_reference=$6,
    completed_at=CASE WHEN $2 IN ('queued','claim_queued') THEN NULL ELSE now() END, next_attempt_at=CASE WHEN $2 IN ('queued','claim_queued') THEN now()+($7::integer * interval '1 millisecond') ELSE next_attempt_at END,
    lease_until=NULL,updated_at=now() WHERE id=$1`,
    [job.id, persistedState, failureClass ?? null, recipient?.id ?? null, recipient?.contact_phone ? maskPhone(recipient.contact_phone) : null,
      providerReference ?? null, retryDelay(job.attempts)]);
}

async function processLight(pool: pg.Pool, job: Job, providers: NotificationProviders) {
  const client = await pool.connect();
  let needsOn: boolean;
  try {
    await client.query("BEGIN");
    const config = await client.query<Config>("SELECT * FROM order_notification_settings WHERE tenant_id=$1", [job.tenant_id]);
    if (!config.rows[0]?.light_enabled) {
      await client.query("COMMIT"); await finishJob(pool, job, "skipped", "disabled"); return;
    }
    if (Number(process.env.TUYA_TENANT_ID) !== job.tenant_id) throw new NotificationFailure("configuration");
    await client.query("INSERT INTO order_light_alerts(tenant_id) VALUES($1) ON CONFLICT DO NOTHING", [job.tenant_id]);
    const current = await client.query<{ is_on: boolean; on_result: string | null }>("SELECT is_on,on_result FROM order_light_alerts WHERE tenant_id=$1 FOR UPDATE", [job.tenant_id]);
    needsOn = !current.rows[0]?.is_on || current.rows[0]?.on_result !== "succeeded";
    // Persist the durable OFF deadline before network I/O. Event creation time
    // makes retries idempotent: they cannot extend the alert window again.
    await client.query(`UPDATE order_light_alerts l SET
      off_at=GREATEST(COALESCE(l.off_at,'-infinity'::timestamptz),GREATEST(e.created_at, CASE WHEN o.delivery_method='pickup' AND o.pickup_schedule_snapshot->>'mode'='scheduled'
        THEN o.pickup_at - interval '30 minutes' END)+($2::integer * interval '1 second')),
      generation=l.generation+1,is_on=true,on_result=CASE WHEN l.is_on THEN l.on_result ELSE 'pending' END,
      off_next_attempt_at=NULL,updated_at=now()
      FROM order_notification_events e JOIN orders o ON o.id=e.order_id AND o.tenant_id=e.tenant_id WHERE l.tenant_id=$1 AND e.tenant_id=l.tenant_id AND e.id=$3`,
      [job.tenant_id, config.rows[0].alert_duration_seconds, job.event_id]);
    await client.query("COMMIT");
    if (needsOn) await providers.light(true);
    await pool.query("UPDATE order_light_alerts SET on_result='succeeded',updated_at=now() WHERE tenant_id=$1", [job.tenant_id]);
    await finishJob(pool, job, "succeeded");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* transaction may already be committed */ }
    const kind = error instanceof NotificationFailure ? error.classification : "transient";
    await finishJob(pool, job, kind === "transient" && job.attempts < MAX_ATTEMPTS ? "queued" : "failed", kind);
  } finally { client.release(); }
}

async function processClaimAlert(pool: pg.Pool, job: Job, providers: NotificationProviders) {
  const client = await pool.connect();
  let dispatchStarted = false;
  try {
    await client.query("BEGIN");
    // Claim/close/reassignment update this same order row. Holding its lock
    // (and shared shift/account locks) through a bounded provider call gives
    // claim and dispatch a definite order, rather than a stale read race.
    const result = await client.query<Recipient>(`SELECT u.id,u.clerk_id,u.tenant_id,u.role,u.status,u.is_active,u.contact_phone,u.notification_preferences
      FROM orders o JOIN lab_tech_shifts s ON s.tenant_id=o.tenant_id AND s.id=o.assigned_shift_id AND s.tech_id=o.assigned_csr_user_id
      JOIN users u ON u.tenant_id=o.tenant_id AND u.id=o.assigned_csr_user_id
      WHERE o.tenant_id=$1 AND o.id=$2 AND o.routed_to='csr_shift'
        AND o.assigned_csr_user_id=$3 AND o.assigned_shift_id=$4
        AND o.accepted_at IS NULL AND o.fulfillment_status='submitted'
        AND o.status IN ('pending','submitted','confirmed')
        AND (o.payment_status='paid' OR (o.payment_status='unpaid' AND o.payment_method='cash' AND COALESCE(o.selected_payment_method,'cash')='cash'))
        AND s.status='active' AND s.clocked_out_at IS NULL AND s.box_assignment_id IN ('sales-box-1','sales-box-2')
        AND u.is_active=true AND u.status='approved'
      FOR UPDATE OF o FOR SHARE OF s,u`,
      [job.tenant_id, job.order_id, job.recipient_user_id, job.recipient_shift_id]);
    const recipient = result.rows[0];
    if (!recipient || !defaultHasPermission(recipient.role, "queue.claim")) {
      await finishJob(client, job, "skipped", "no_active_unclaimed_assignment");
    } else if (job.notification_type === "csr_claim_push") {
      const prefs = recipient.notification_preferences as Record<string, unknown> | null;
      if (prefs?.inAppAlerts === false || !providers.push) {
        await finishJob(client, job, "skipped", prefs?.inAppAlerts === false ? "opted_out" : "configuration");
      } else {
        dispatchStarted = true;
        const result = await providers.push({ tenantId: job.tenant_id, userId: recipient.id, payload: {
          type: "order", title: "New MyOrder.fun order", body: "An order is waiting. Open Orders to review and claim it.",
          url: "/orders", tag: `claim-order-${job.order_id}`,
        } });
        // A partial send or lost response is never retried: some devices may
        // have received it already. SMS remains the independent escalation.
        await finishJob(client, job, result.sent > 0 ? "succeeded" : result.failed > 0 ? "uncertain" : "skipped",
          result.failed > 0 ? "push_delivery_uncertain" : result.skipped ? "configuration" : result.sent === 0 ? "no_subscription" : undefined);
      }
    } else {
      const config = await client.query<Config>("SELECT * FROM order_notification_settings WHERE tenant_id=$1 FOR SHARE", [job.tenant_id]);
      if (!config.rows[0]?.sms_enabled || process.env.SMS_ENABLED !== "true") {
        await finishJob(client, job, "skipped", "disabled");
      } else if (!eligible(recipient, job.tenant_id) || !recipient.contact_phone) {
        await finishJob(client, job, "skipped", "no_eligible_recipient");
      } else if (!providers.verifySmsContact || !await providers.verifySmsContact(recipient.clerk_id, recipient.contact_phone)) {
        await finishJob(client, job, "skipped", "phone_not_verified");
      } else {
        dispatchStarted = true;
        const text = `New MyOrder.fun order #${job.order_id} is still waiting. Open Orders to review and claim it.`;
        try {
          const reference = await providers.sms(recipient.contact_phone, text);
          await finishJob(client, job, "succeeded", undefined, recipient, reference);
        } catch (error) {
          const kind = error instanceof NotificationFailure ? error.classification : "uncertain";
          const state = kind === "transient" && job.attempts < MAX_ATTEMPTS ? "queued" : kind === "uncertain" ? "uncertain" : "failed";
          await finishJob(client, job, state, kind, recipient);
        }
      }
    }
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK");
    // Even if committing the result fails, never replay a potentially sent
    // alert. Before provider dispatch, normal database failures may retry.
    await finishJob(client, job, dispatchStarted ? "uncertain" : job.attempts < MAX_ATTEMPTS ? "queued" : "failed",
      dispatchStarted ? "dispatch_result_uncertain" : "database_error");
  } finally { client.release(); }
}

export async function processDueLightOff(pool: pg.Pool, providers: NotificationProviders): Promise<boolean> {
  const configuredTenantId = Number(process.env.TUYA_TENANT_ID);
  if (!Number.isSafeInteger(configuredTenantId) || configuredTenantId <= 0) return false;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const due = await client.query<{ tenant_id: number; generation: string; off_at: Date }>(`SELECT tenant_id,generation,off_at FROM order_light_alerts
      WHERE tenant_id=$1 AND is_on=true AND off_at<=now() AND (off_next_attempt_at IS NULL OR off_next_attempt_at<=now())
      ORDER BY off_at FOR UPDATE SKIP LOCKED LIMIT 1`, [configuredTenantId]);
    const current = due.rows[0];
    if (!current) { await client.query("COMMIT"); return false; }
    const again = await client.query<{ generation: string; due: boolean }>("SELECT generation,off_at<=now() AS due FROM order_light_alerts WHERE tenant_id=$1", [current.tenant_id]);
    if (again.rows[0]?.generation !== current.generation || !again.rows[0]?.due) { await client.query("COMMIT"); return true; }
    try {
      await providers.light(false);
      await client.query("UPDATE order_light_alerts SET is_on=false,on_result='off',off_at=NULL,off_result='succeeded',off_attempts=0,off_next_attempt_at=NULL,updated_at=now() WHERE tenant_id=$1", [current.tenant_id]);
    } catch {
      await client.query(`UPDATE order_light_alerts SET off_result='failed',off_attempts=off_attempts+1,
        off_next_attempt_at=now()+(LEAST(30000,1000*power(2,LEAST(off_attempts,5))) * interval '1 millisecond'),updated_at=now() WHERE tenant_id=$1`, [current.tenant_id]);
    }
    await client.query("COMMIT"); return true;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export async function processOneNotificationJob(pool: pg.Pool, providers: NotificationProviders, tenantFilter: number | null = null): Promise<boolean> {
  // Expired SMS leases are uncertain: sending again could duplicate an SMS.
  await pool.query("UPDATE order_notification_jobs SET state='uncertain',failure_class='worker_restart_after_dispatch',lease_until=NULL,completed_at=now(),updated_at=now() WHERE ((state='processing' AND notification_type='staff_sms') OR state='claim_processing') AND lease_until<now()");
  const result = await pool.query<Job>(`UPDATE order_notification_jobs SET state=CASE WHEN notification_type IN ('csr_claim_push','csr_claim_sms') THEN 'claim_processing' ELSE 'processing' END,attempts=attempts+1,lease_until=now()+interval '30 seconds',updated_at=now()
    WHERE id=(SELECT id FROM order_notification_jobs WHERE (state IN ('queued','claim_queued') OR (state='processing' AND notification_type='tuya_on' AND lease_until<now()))
      AND ($1::integer IS NULL OR tenant_id=$1) AND next_attempt_at<=now()
      AND (notification_type<>'csr_claim_sms' OR EXISTS (
        SELECT 1 FROM order_notification_jobs p WHERE p.tenant_id=order_notification_jobs.tenant_id
          AND p.order_id=order_notification_jobs.order_id AND p.notification_type='csr_claim_push'
          AND p.state IN ('succeeded','skipped','failed','uncertain')
          AND p.completed_at+(${CLAIM_ALERT_DELAY_SECONDS} * interval '1 second')<=now()))
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=order_notification_jobs.order_id AND o.tenant_id=order_notification_jobs.tenant_id
        AND order_notification_jobs.notification_type='tuya_on' AND o.delivery_method='pickup'
        AND o.pickup_schedule_snapshot->>'mode'='scheduled' AND o.pickup_at>now()+interval '30 minutes')
      ORDER BY CASE WHEN notification_type='csr_claim_push' THEN 0 ELSE 1 END,next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [tenantFilter]);
  const job = result.rows[0];
  if (!job) return false;
  try {
    if (job.notification_type === "tuya_on") {
      const { rowCount } = await pool.query(`SELECT 1 FROM orders WHERE id=$1 AND tenant_id=$2
        AND delivery_method='pickup' AND pickup_schedule_snapshot->>'mode'='scheduled'
        AND status IN ('cancelled','refunded','archived','voided','completed')`, [job.order_id, job.tenant_id]);
      if (rowCount) await finishJob(pool, job, "skipped", "order_closed");
      else await processLight(pool, job, providers);
    } else if (job.notification_type === "staff_sms") {
      // Superseded legacy jobs must never send immediately or to off-shift
      // fallback recipients when the new worker begins after deployment.
      await finishJob(pool, job, "skipped", "legacy_sms_superseded");
    } else await processClaimAlert(pool, job, providers);
  } catch {
    await finishJob(pool, job, "failed", "worker_error");
  }
  logger.info({ event: "order_notification_processed", eventId: job.event_id, orderId: job.order_id, tenantId: job.tenant_id,
    notificationType: job.notification_type, attempt: job.attempts, deviceAlias: job.notification_type === "tuya_on" ? DEVICE_ALIAS : undefined }, "Order notification processed");
  return true;
}

let timer: NodeJS.Timeout | null = null;
export function startOrderNotificationWorker(providers: NotificationProviders = { light: sendTuyaSwitch, sms: sendStaffSms, push: sendPwaPushToUser, verifySmsContact: verifyClerkSmsContact }) {
  if (process.env.ORDER_NOTIFICATION_WORKER_ENABLED !== "1" || timer) return;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ...(process.env.DB_SSL === "false" ? { ssl: false } : {}) });
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processDueLightOff(pool, providers);
      for (let i = 0; i < 5; i++) if (!(await processOneNotificationJob(pool, providers))) break;
    } catch { logger.warn({ event: "order_notification_worker_failure", failureClass: "database_or_worker" }, "Order notification worker will retry"); }
    finally { running = false; }
  }, POLL_MS);
  timer.unref();
}
