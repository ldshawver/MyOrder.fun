/** Disposable migrated clone only: RUN_ORDER_NOTIFICATION_INTEGRATION=1. */
import { randomUUID } from "node:crypto";
import pg from "pg";
import express from "express";
import supertest from "supertest";
import { sql } from "drizzle-orm";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
const webPush = vi.hoisted(() => ({setVapidDetails:vi.fn(),sendNotification:vi.fn(async (_subscription:unknown,_payload:string,_options:unknown) => ({}))}));
vi.mock("web-push", () => ({default:webPush}));
import { sendPwaPushToUser } from "../pwaPushSender";
const clerk = vi.hoisted(() => ({getUser:vi.fn()}));
vi.mock("@clerk/express", () => ({clerkClient:{users:clerk}}));
const readinessActor = vi.hoisted(() => ({value: null as Record<string, unknown> | null}));
vi.mock("../auth", () => ({
  requireAuth: (_req:express.Request,_res:express.Response,next:express.NextFunction) => next(),
  loadDbUser: (req:express.Request,_res:express.Response,next:express.NextFunction) => { Object.assign(req,{dbUser:readinessActor.value}); next(); },
  requireDbUser: (_req:express.Request,_res:express.Response,next:express.NextFunction) => next(),
  requireApproved: (_req:express.Request,_res:express.Response,next:express.NextFunction) => next(),
}));
import pushRouter from "../../routes/pwa-push";
import { enqueueOrderCreated, verifyClerkSmsContact, NotificationFailure, processDueLightOff,
  processOneNotificationJob, type NotificationProviders } from "../orderNotifications";

const enabled = process.env.RUN_ORDER_NOTIFICATION_INTEGRATION === "1";
const { Pool } = pg;
let pool: pg.Pool;
let tenantA: number;
let tenantB: number;
let customer: number;
let csr: number;
let admin: number;
let supervisor: number;
const suffix = randomUUID().slice(0, 8);
const phones = { csr: "+15550001111", admin: "+15550002222", supervisor: "+15550003333" };
async function createOrder(tenantId = tenantA, assigned?: { userId: number; shiftId: number }) {
  const result = await pool.query<{ id: number; created_at: Date }>(`INSERT INTO orders(tenant_id,customer_id,subtotal,tax,total,status,payment_status,fulfillment_status,payment_method,selected_payment_method,
    assigned_csr_user_id,assigned_shift_id,routed_to,route_source) VALUES($1,$2,10,0,10,'submitted','unpaid','submitted','cash','cash',$3,$4,$5,$6)
    RETURNING id,created_at`, [tenantId, customer, assigned?.userId ?? null, assigned?.shiftId ?? null,
      assigned ? "csr_shift" : "default_queue", assigned ? "active_csr" : "general_account"]);
  return result.rows[0]!;
}
async function count(orderId: number) {
  const result = await pool.query<{ events: string; jobs: string }>(`SELECT
    (SELECT count(*) FROM order_notification_events WHERE tenant_id=$1 AND order_id=$2) AS events,
    (SELECT count(*) FROM order_notification_jobs WHERE tenant_id=$1 AND order_id=$2) AS jobs`, [tenantA, orderId]);
  return { events: Number(result.rows[0]?.events), jobs: Number(result.rows[0]?.jobs) };
}
(enabled ? describe : describe.skip)("durable order-created notifications on migrated clone", () => {
  beforeAll(async () => {
    expect(process.env.DATABASE_URL).toMatch(/(?:127\.0\.0\.1|localhost):\d+\//);
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, ssl: false });
    const tenants = await pool.query<{ id: number }>("INSERT INTO tenants(name,slug,status) VALUES($1,$2,'active'),($3,$4,'active') RETURNING id",
      [`Notification A ${suffix}`, `notification-a-${suffix}`, `Notification B ${suffix}`, `notification-b-${suffix}`]);
    tenantA = tenants.rows[0]!.id; tenantB = tenants.rows[1]!.id;
    const users = await pool.query<{ id: number }>(`INSERT INTO users(clerk_id,email,normalized_email,role,tenant_id,status,is_active,identity_status,provisioning_status,contact_phone)
      VALUES($1,$2,$2,'user',$3,'approved',true,'verified','active',NULL),
      ($4,$5,$5,'csr',$3,'approved',true,'verified','active',$6),
      ($7,$8,$8,'admin',$3,'approved',true,'verified','active',$9),
      ($10,$11,$11,'supervisor',$3,'approved',true,'verified','active',$12)
      RETURNING id`, [`notify-customer-${suffix}`,`customer-${suffix}@example.test`,tenantA,
        `notify-csr-${suffix}`,`csr-${suffix}@example.test`,phones.csr,
        `notify-admin-${suffix}`,`admin-${suffix}@example.test`,phones.admin,
        `notify-supervisor-${suffix}`,`supervisor-${suffix}@example.test`,phones.supervisor]);
    [customer, csr, admin, supervisor] = users.rows.map(row => row.id);
    await pool.query("UPDATE users SET notification_preferences=$2::jsonb WHERE id=$1", [csr,JSON.stringify({smsTexts:true,inAppAlerts:true})]);
    await pool.query("INSERT INTO order_notification_settings(tenant_id,light_enabled,sms_enabled,alert_duration_seconds,general_assignee_user_id,general_fallback_user_id) VALUES($1,true,true,60,$2,$3)", [tenantA, admin, supervisor]);
    process.env.TUYA_TENANT_ID = String(tenantA);
    process.env.SMS_ENABLED = "true";
  });
  afterAll(async () => { if (pool) await pool.end(); });

  it("commits one event and one light job for general queue; duplicate enqueue and rollback create no duplicates", async () => {
    const order = await createOrder();
    await db.transaction(async tx => { await enqueueOrderCreated(tx, tenantA, order.id, order.created_at); });
    expect(await count(order.id)).toEqual({ events: 1, jobs: 1 });
    const deadline = (await pool.query<{ off_at: Date }>("SELECT off_at FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!.off_at;
    await db.transaction(async tx => { await enqueueOrderCreated(tx, tenantA, order.id, order.created_at); });
    expect(await count(order.id)).toEqual({ events: 1, jobs: 1 });
    expect((await pool.query<{ off_at: Date }>("SELECT off_at FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!.off_at).toEqual(deadline);
    let rolledId = 0;
    await expect(db.transaction(async tx => {
      const result = await tx.execute(sql`INSERT INTO orders(tenant_id,customer_id,subtotal,tax,total,status,payment_status)
        VALUES(${tenantA},${customer},10,0,10,'submitted','unpaid') RETURNING id,created_at`);
      const row = (Array.isArray(result) ? result : result.rows)[0] as { id: number; created_at: Date };
      rolledId = row.id;
      await enqueueOrderCreated(tx, tenantA, row.id, new Date(row.created_at));
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await count(rolledId)).toEqual({ events: 0, jobs: 0 });
    expect((await pool.query("SELECT id FROM orders WHERE id=$1", [rolledId])).rows).toHaveLength(0);
  });

  async function clearJobs() {
    await pool.query("DELETE FROM order_notification_jobs WHERE tenant_id=$1", [tenantA]);
    await pool.query("DELETE FROM order_notification_events WHERE tenant_id=$1", [tenantA]);
    await pool.query("UPDATE order_notification_settings SET light_enabled=false,sms_enabled=true WHERE tenant_id=$1", [tenantA]);
    await pool.query("UPDATE lab_tech_shifts SET status='completed',clocked_out_at=now() WHERE tenant_id=$1 AND tech_id=$2 AND status='active'", [tenantA,csr]);
  }
  async function activeOrder() {
    const shift = (await pool.query<{id:number}>("INSERT INTO lab_tech_shifts(tenant_id,tech_id,status,box_assignment_id) VALUES($1,$2,'active','sales-box-1') RETURNING id", [tenantA,csr])).rows[0]!;
    const order = await createOrder(tenantA, {userId:csr,shiftId:shift.id});
    return { order, shift };
  }
  async function enqueue(order: {id:number;created_at:Date}) {
    await db.transaction(tx => enqueueOrderCreated(tx, tenantA, order.id, order.created_at));
  }
  async function advanceSms(orderId: number) {
    await pool.query("UPDATE order_notification_jobs SET next_attempt_at=now()-interval '1 second',completed_at=now()-interval '121 seconds' WHERE order_id=$1 AND tenant_id=$2", [orderId,tenantA]);
  }
  async function states(orderId: number) {
    return (await pool.query<{notification_type:string;state:string;failure_class:string|null}>("SELECT notification_type,state,failure_class FROM order_notification_jobs WHERE order_id=$1 AND tenant_id=$2 ORDER BY notification_type", [orderId,tenantA])).rows;
  }
  const mocked = () => ({ light: vi.fn(async (_on:boolean) => {}),
    push: vi.fn(async (_input: Parameters<NonNullable<NotificationProviders["push"]>>[0]) => ({attempted:1,sent:1,failed:0,skipped:false})),
    sms: vi.fn(async (_phone:string,_text:string) => "SM_TEST"), verifySmsContact:vi.fn(async () => true) });
  async function drain(providers: NotificationProviders) {
    for (let i=0;i<5;i++) if (!await processOneNotificationJob(pool,providers,tenantA)) break;
  }

  it("pushes immediately only to the assigned shift, never SMS before two minutes, then deduplicates escalation", async () => {
    await clearJobs();
    const {order} = await activeOrder();
    await enqueue(order);
    await enqueue(order);
    expect(await count(order.id)).toEqual({events:1,jobs:3});
    const priorWorker = await pool.query("SELECT 1 FROM order_notification_jobs WHERE order_id=$1 AND state='queued' AND notification_type<>'tuya_on'", [order.id]);
    expect(priorWorker.rowCount).toBe(0);
    const providers = mocked();
    await drain(providers);
    expect(providers.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({tenantId:tenantA,userId:csr,payload:expect.objectContaining({url:"/orders",type:"order"})}));
    expect(providers.sms).not.toHaveBeenCalled();
    // Backdating only SMS cannot skip the full two-minute interval after push.
    await pool.query("UPDATE order_notification_jobs SET next_attempt_at=now() WHERE order_id=$1 AND notification_type='csr_claim_sms'", [order.id]);
    await drain(providers);
    expect(providers.sms).not.toHaveBeenCalled();
    await advanceSms(order.id);
    await Promise.all([drain(providers),drain(providers)]);
    expect(providers.sms).toHaveBeenCalledExactlyOnceWith(phones.csr,expect.stringContaining("still waiting"));
    expect(providers.push).toHaveBeenCalledTimes(1);
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")?.state).toBe("succeeded");
  });

  it.each(["claimed","closed","shift-ended","reassigned","opted-out"] as const)("suppresses SMS after %s", async reason => {
    await clearJobs();
    const {order,shift} = await activeOrder();
    await enqueue(order);
    const providers = mocked();
    await drain(providers);
    expect(providers.push).toHaveBeenCalledTimes(1);
    await advanceSms(order.id);
    if (reason==="claimed") await pool.query("UPDATE orders SET accepted_at=now(),fulfillment_status='in_progress',status='in_progress' WHERE id=$1",[order.id]);
    if (reason==="closed") await pool.query("UPDATE orders SET status='cancelled',fulfillment_status='cancelled' WHERE id=$1",[order.id]);
    if (reason==="shift-ended") await pool.query("UPDATE lab_tech_shifts SET status='completed',clocked_out_at=now() WHERE id=$1",[shift.id]);
    if (reason==="reassigned") await pool.query("UPDATE orders SET assigned_shift_id=NULL,assigned_csr_user_id=NULL,routed_to='default_queue' WHERE id=$1",[order.id]);
    if (reason==="opted-out") await pool.query("UPDATE users SET notification_preferences='{\"smsTexts\":false}'::jsonb WHERE id=$1",[csr]);
    await drain(providers);
    expect(providers.sms).not.toHaveBeenCalled();
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")?.state).toBe("skipped");
    if (reason==="opted-out") await pool.query("UPDATE users SET notification_preferences='{\"smsTexts\":true}'::jsonb WHERE id=$1",[csr]);
  });

  it("does not emit staff channels for off-shift, General Queue, unpaid digital, or wrong tenant; verified paid digital qualifies", async () => {
    await clearJobs();
    const general=await createOrder();
    await enqueue(general);
    const {order,shift}=await activeOrder();
    await pool.query("UPDATE orders SET payment_method='paypal',selected_payment_method='paypal' WHERE id=$1",[order.id]);
    await enqueue(order);
    expect(await count(order.id)).toEqual({events:1,jobs:1});
    const paid=await createOrder(tenantA,{userId:csr,shiftId:shift.id});
    await pool.query("UPDATE orders SET status='confirmed',payment_status='paid',payment_method='paypal_verified',selected_payment_method='paypal_verified' WHERE id=$1",[paid.id]);
    await enqueue(paid);
    const providers=mocked();
    expect(await processOneNotificationJob(pool,providers,tenantB)).toBe(false);
    await drain(providers);
    expect(providers.push).toHaveBeenCalledTimes(1);
    expect(providers.push.mock.calls[0]?.[0].userId).toBe(csr);
    await pool.query("UPDATE lab_tech_shifts SET status='completed',clocked_out_at=now() WHERE id=$1",[shift.id]);
    const off=await createOrder(tenantA,{userId:csr,shiftId:shift.id});
    await enqueue(off);
    expect(await count(off.id)).toEqual({events:1,jobs:1});
    await drain(providers);
    expect(providers.push).toHaveBeenCalledTimes(1);
  });

  it("claim winning the order-row lock suppresses concurrent escalation", async () => {
    await clearJobs();
    const {order}=await activeOrder();
    await enqueue(order);
    const providers=mocked();
    await drain(providers);
    await advanceSms(order.id);
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE orders SET accepted_at=now(),status='in_progress',fulfillment_status='in_progress' WHERE id=$1",[order.id]);
      const processing=processOneNotificationJob(pool,providers,tenantA);
      // Wait until the worker acquires the durable job lease, then commit
      // before it can read the now-claimed order.
      await vi.waitFor(async()=>expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")?.state).toBe("claim_processing"));
      await client.query("COMMIT");
      await processing;
      expect(providers.sms).not.toHaveBeenCalled();
    } finally { await client.query("ROLLBACK"); client.release(); }
  });

  it("worker restart marks an expired push lease uncertain, then waiting SMS only once (no push replay)", async () => {
    await clearJobs();
    const {order}=await activeOrder();
    await enqueue(order);
    const providers=mocked();
    await pool.query("UPDATE order_notification_jobs SET state='claim_processing',lease_until=now()-interval '1 second' WHERE order_id=$1 AND notification_type='csr_claim_push'",[order.id]);
    await drain(providers);
    expect(providers.push).not.toHaveBeenCalled();
    expect(providers.sms).not.toHaveBeenCalled();
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_push")?.state).toBe("uncertain");
    await advanceSms(order.id);
    await drain(providers);
    expect(providers.sms).toHaveBeenCalledTimes(1);
  });

  it("a failed push attempt still allows only one delayed SMS; missing consent suppresses SMS", async () => {
    await clearJobs();
    const {order,shift}=await activeOrder();
    await enqueue(order);
    const providers=mocked();
    providers.push.mockRejectedValueOnce(new Error("synthetic push failure"));
    await drain(providers);
    expect(providers.sms).not.toHaveBeenCalled();
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_push")?.state).toBe("uncertain");
    await advanceSms(order.id);
    await drain(providers);
    expect(providers.sms).toHaveBeenCalledTimes(1);
    expect(providers.push).toHaveBeenCalledTimes(1);
    const lackingConsent=await createOrder(tenantA,{userId:csr,shiftId:shift.id});
    await pool.query("UPDATE users SET notification_preferences='{}'::jsonb WHERE id=$1",[csr]);
    await enqueue(lackingConsent);
    await drain(providers);
    await advanceSms(lackingConsent.id);
    await drain(providers);
    expect(providers.sms).toHaveBeenCalledTimes(1);
    await pool.query("UPDATE users SET notification_preferences=$2::jsonb WHERE id=$1",[csr,JSON.stringify({smsTexts:true,inAppAlerts:true})]);
  });

  it("retries only definitively rejected SMS, rechecking claim and shift before each retry", async () => {
    await clearJobs();
    const {order}=await activeOrder();
    await enqueue(order);
    const providers=mocked();
    await drain(providers);
    await advanceSms(order.id);
    providers.sms.mockRejectedValueOnce(new NotificationFailure("transient"));
    await drain(providers);
    expect(providers.sms).toHaveBeenCalledTimes(1);
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")?.state).toBe("claim_queued");
    await pool.query("UPDATE orders SET accepted_at=now(),status='in_progress',fulfillment_status='in_progress' WHERE id=$1",[order.id]);
    await advanceSms(order.id);
    await drain(providers);
    expect(providers.sms).toHaveBeenCalledTimes(1);
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")?.state).toBe("skipped");
  });

  it("the actual push adapter selects only the specified tenant and recipient, never inactive subscriptions", async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS pwa_push_subscriptions (
      id serial PRIMARY KEY,user_id integer NOT NULL,tenant_id integer,device_id text NOT NULL,endpoint text NOT NULL UNIQUE,
      subscription jsonb NOT NULL,is_active boolean NOT NULL DEFAULT true,updated_at timestamptz DEFAULT now())`);
    for (const [userId,tenantId,label,isActive] of [[csr,tenantA,"csr",true],[customer,tenantA,"customer",true],[csr,tenantB,"foreign",true],[csr,tenantA,"inactive",false]] as const) {
      const endpoint=`https://fcm.googleapis.com/fcm/send/${suffix}/${label}`;
      await pool.query("INSERT INTO pwa_push_subscriptions(user_id,tenant_id,device_id,endpoint,subscription,is_active) VALUES($1,$2,$3,$4,$5,$6)",
        [userId,tenantId,label,endpoint,JSON.stringify({endpoint,keys:{p256dh:"synthetic",auth:"synthetic"}}),isActive]);
    }
    const privateEndpoint=`https://192.0.2.1/${suffix}`;
    await pool.query("INSERT INTO pwa_push_subscriptions(user_id,tenant_id,device_id,endpoint,subscription,is_active) VALUES($1,$2,$3,$4,$5,true)",
      [csr,tenantA,"invalid",privateEndpoint,JSON.stringify({endpoint:privateEndpoint,keys:{p256dh:"synthetic",auth:"synthetic"}})]);
    const previous={PUSH_ENABLED:process.env.PUSH_ENABLED,VAPID_PUBLIC_KEY:process.env.VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY:process.env.VAPID_PRIVATE_KEY};
    Object.assign(process.env,{PUSH_ENABLED:"true",VAPID_PUBLIC_KEY:"synthetic",VAPID_PRIVATE_KEY:"synthetic"});
    try {
      const result=await sendPwaPushToUser({tenantId:tenantA,userId:csr,payload:{type:"order",title:"New order",body:"Claim it",url:"/orders"}});
      expect(result).toMatchObject({attempted:1,sent:1});
      expect(webPush.sendNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({endpoint:`https://fcm.googleapis.com/fcm/send/${suffix}/csr`}),expect.any(String),expect.objectContaining({TTL:120}));
    } finally {
      for (const [name,value] of Object.entries(previous)) {
        if (value===undefined) delete process.env[name]; else process.env[name]=value;
      }
    }
  });

  it("requires a matching verified Clerk phone before any SMS and fails closed on lookup error", async () => {
    clerk.getUser.mockResolvedValue({id:"user_test",phoneNumbers:[{phoneNumber:phones.csr,verification:{status:"verified"}},{phoneNumber:phones.admin,verification:{status:"unverified"}}]});
    expect(await verifyClerkSmsContact("user_test",phones.csr)).toBe(true);
    expect(await verifyClerkSmsContact("user_test",phones.admin)).toBe(false);
    expect(await verifyClerkSmsContact("user_test",phones.supervisor)).toBe(false);
    clerk.getUser.mockRejectedValueOnce(new Error("synthetic lookup error"));
    expect(await verifyClerkSmsContact("user_test",phones.csr)).toBe(false);
    await clearJobs();
    const {order}=await activeOrder();
    const providers=mocked();
    providers.verifySmsContact.mockResolvedValueOnce(false);
    await enqueue(order);
    await drain(providers);
    await advanceSms(order.id);
    await drain(providers);
    expect(providers.sms).not.toHaveBeenCalled();
    expect((await states(order.id)).find(row=>row.notification_type==="csr_claim_sms")).toMatchObject({state:"skipped",failure_class:"phone_not_verified"});
  });

  it("CSR readiness route exposes only self status booleans and refuses ordinary customers", async () => {
    await clearJobs();
    await activeOrder();
    const app=express();
    app.use("/api",pushRouter);
    readinessActor.value={id:csr,tenantId:tenantA,role:"csr",clerkId:"user_test",contactPhone:phones.csr,notificationPreferences:{smsTexts:true,inAppAlerts:true}};
    clerk.getUser.mockResolvedValue({id:"user_test",phoneNumbers:[{phoneNumber:phones.csr,verification:{status:"verified"}}]});
    const response=await supertest(app).get("/api/pwa/push/claim-alert-readiness");
    expect(response.status,response.text).toBe(200);
    expect(response.body).toMatchObject({shiftActive:true,pushOptIn:true,pushSubscribed:true,smsOptIn:true,phoneVerified:true,smsTenantEnabled:true});
    expect(Object.values(response.body).every(value=>typeof value==="boolean")).toBe(true);
    expect(response.text).not.toContain(phones.csr);
    expect(response.text).not.toContain("user_test");
    readinessActor.value={id:customer,tenantId:tenantA,role:"user"};
    expect((await supertest(app).get("/api/pwa/push/claim-alert-readiness")).status).toBe(403);
    readinessActor.value=null;
  });

  it("does not send historical immediate staff SMS even with configured fallback", async () => {
    await clearJobs();
    const general=await createOrder();
    await enqueue(general);
    await pool.query("INSERT INTO order_notification_jobs(tenant_id,event_id,order_id,notification_type) SELECT tenant_id,id,order_id,'staff_sms' FROM order_notification_events WHERE order_id=$1",[general.id]);
    const providers=mocked();
    await drain(providers);
    expect(providers.sms).not.toHaveBeenCalled();
    expect((await states(general.id)).find(row=>row.notification_type==="staff_sms")?.state).toBe("skipped");
  });

  it("extends overlapping alert windows and ignores a stale OFF deadline", async () => {
    await pool.query("DELETE FROM order_notification_jobs WHERE tenant_id=$1", [tenantA]);
    await pool.query("DELETE FROM order_notification_events WHERE tenant_id=$1", [tenantA]);
    await pool.query("DELETE FROM order_light_alerts WHERE tenant_id=$1", [tenantA]);
    await pool.query("UPDATE order_notification_settings SET sms_enabled=false,light_enabled=true WHERE tenant_id=$1", [tenantA]);
    const first = await createOrder();
    await db.transaction(async tx => enqueueOrderCreated(tx, tenantA, first.id, new Date(Date.now() - 40_000)));
    const second = await createOrder();
    await db.transaction(async tx => enqueueOrderCreated(tx, tenantA, second.id, second.created_at));
    const light = vi.fn(async (_on: boolean) => {});
    const providers: NotificationProviders = { light, sms: vi.fn(async () => "SM_TEST") };
    for (let i = 0; i < 4; i++) await processOneNotificationJob(pool, providers, tenantA);
    expect(light).toHaveBeenCalledWith(true);
    expect(light.mock.calls.filter(call => call[0] === true)).toHaveLength(1);
    const deadline = (await pool.query<{ off_at: Date; generation: string }>("SELECT off_at,generation FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!;
    expect(deadline.off_at.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(await processDueLightOff(pool, providers)).toBe(false);
    expect(light.mock.calls.filter(call => call[0] === false)).toHaveLength(0);
    await pool.query("UPDATE order_light_alerts SET off_at=now()-interval '1 second' WHERE tenant_id=$1", [tenantA]);
    expect(await processDueLightOff(pool, providers)).toBe(true);
    expect(light.mock.calls.filter(call => call[0] === false)).toHaveLength(1);
  });

  it("retries failed OFF and never retries ambiguous SMS", async () => {
    await pool.query("UPDATE order_light_alerts SET is_on=true,off_at=now()-interval '1 second',off_next_attempt_at=NULL WHERE tenant_id=$1", [tenantA]);
    let offCalls = 0;
    const light = vi.fn(async (on: boolean) => { if (!on && ++offCalls === 1) throw new NotificationFailure("transient"); });
    const providers: NotificationProviders = { light, sms: vi.fn(async () => "SM_TEST") };
    expect(await processDueLightOff(pool, providers)).toBe(true);
    expect((await pool.query<{ is_on: boolean }>("SELECT is_on FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!.is_on).toBe(true);
    await pool.query("UPDATE order_light_alerts SET off_next_attempt_at=now()-interval '1 second' WHERE tenant_id=$1", [tenantA]);
    expect(await processDueLightOff(pool, providers)).toBe(true);
    expect(offCalls).toBe(2);
    await pool.query("UPDATE order_notification_settings SET sms_enabled=true WHERE tenant_id=$1", [tenantA]);
    await clearJobs();
    const {order} = await activeOrder();
    await enqueue(order);
    await drain(mocked());
    await advanceSms(order.id);
    const uncertain = vi.fn(async () => { throw new NotificationFailure("uncertain"); });
    const smsProviders: NotificationProviders = { light: vi.fn(async () => {}), sms: uncertain, verifySmsContact:vi.fn(async()=>true) };
    for (let i = 0; i < 3; i++) await processOneNotificationJob(pool, smsProviders, tenantA);
    expect(uncertain).toHaveBeenCalledTimes(1);
    const smsJob = (await pool.query<{ state: string; masked_destination: string }>(
      "SELECT state,masked_destination FROM order_notification_jobs WHERE tenant_id=$1 AND order_id=$2 AND notification_type='csr_claim_sms'", [tenantA, order.id])).rows[0]!;
    expect(smsJob.state).toBe("uncertain");
    expect(smsJob.masked_destination).toBe("***-***-1111");
    expect(JSON.stringify(smsJob)).not.toContain(phones.csr);
  });

  it("keeps a committed order and durable deadline when Tuya ON fails, then retries independently", async () => {
    await pool.query("DELETE FROM order_notification_jobs WHERE tenant_id=$1", [tenantA]);
    await pool.query("DELETE FROM order_notification_events WHERE tenant_id=$1", [tenantA]);
    await pool.query("UPDATE order_light_alerts SET is_on=false,off_at=NULL,on_result='off' WHERE tenant_id=$1", [tenantA]);
    await pool.query("UPDATE order_notification_settings SET sms_enabled=false,light_enabled=true WHERE tenant_id=$1", [tenantA]);
    const order = await createOrder();
    await db.transaction(async tx => enqueueOrderCreated(tx, tenantA, order.id, order.created_at));
    let attempts = 0;
    const providers: NotificationProviders = { light: vi.fn(async on => {
      if (on && ++attempts === 1) throw new NotificationFailure("transient");
    }), sms: vi.fn(async () => "SM_TEST") };
    await processOneNotificationJob(pool, providers, tenantA);
    expect((await pool.query("SELECT id FROM orders WHERE id=$1", [order.id])).rows).toHaveLength(1);
    expect((await pool.query<{ state: string }>("SELECT state FROM order_notification_jobs WHERE order_id=$1 AND notification_type='tuya_on'", [order.id])).rows[0]!.state).toBe("queued");
    expect((await pool.query<{ off_at: Date }>("SELECT off_at FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!.off_at).toBeInstanceOf(Date);
    await pool.query("UPDATE order_notification_jobs SET next_attempt_at=now()-interval '1 second' WHERE order_id=$1 AND notification_type='tuya_on'", [order.id]);
    for (let i = 0; i < 2; i++) await processOneNotificationJob(pool, providers, tenantA);
    expect((await pool.query<{ state: string }>("SELECT state FROM order_notification_jobs WHERE order_id=$1 AND notification_type='tuya_on'", [order.id])).rows[0]!.state).toBe("succeeded");
    expect(attempts).toBe(2);
  });

  it("holds the light until the scheduled pickup preparation window", async () => {
    await pool.query("DELETE FROM order_notification_jobs WHERE tenant_id=$1", [tenantA]);
    await pool.query("DELETE FROM order_light_alerts WHERE tenant_id=$1", [tenantA]);
    const order = await createOrder();
    const pickupAt = new Date(Date.now() + 3_600_000);
    await pool.query(`UPDATE orders SET delivery_method='pickup', pickup_at=$2,
      pickup_schedule_snapshot='{"mode":"scheduled"}' WHERE id=$1`, [order.id, pickupAt]);
    await db.transaction(async tx => enqueueOrderCreated(tx, tenantA, order.id, order.created_at, pickupAt));

    const light = vi.fn(async (_on: boolean) => {});
    const providers: NotificationProviders = { light, sms: vi.fn(async () => "SM_TEST") };
    expect(await processOneNotificationJob(pool, providers, tenantA)).toBe(false);
    expect(light).not.toHaveBeenCalled();
    const due = await pool.query<{ next_attempt_at: Date }>(
      "SELECT next_attempt_at FROM order_notification_jobs WHERE order_id=$1 AND notification_type='tuya_on'", [order.id]);
    expect(due.rows[0]!.next_attempt_at.getTime()).toBe(pickupAt.getTime() - 1_800_000);

    await pool.query("UPDATE order_notification_jobs SET next_attempt_at=now() WHERE order_id=$1 AND notification_type='tuya_on'", [order.id]);
    expect(await processOneNotificationJob(pool, providers, tenantA)).toBe(false);
    await pool.query("UPDATE orders SET pickup_at=now()+interval '29 minutes 55 seconds' WHERE id=$1", [order.id]);
    expect(await processOneNotificationJob(pool, providers, tenantA)).toBe(true);
    expect(light).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("serializes simultaneous orders and keeps the latest durable OFF deadline", async () => {
    const orders = await Promise.all(Array.from({ length: 6 }, () => createOrder()));
    const times = orders.map((_, index) => new Date(Date.now() + index * 1_000));
    await Promise.all(orders.map((order, index) =>
      db.transaction(async tx => enqueueOrderCreated(tx, tenantA, order.id, times[index]!))));
    const alert = (await pool.query<{ off_at: Date; generation: string }>(
      "SELECT off_at,generation FROM order_light_alerts WHERE tenant_id=$1", [tenantA])).rows[0]!;
    expect(alert.off_at.getTime()).toBeGreaterThanOrEqual(times[5]!.getTime() + 60_000);
    for (const order of orders) expect(await count(order.id)).toEqual({ events: 1, jobs: 1 });
  });
});
