/** Disposable PostgreSQL only; providers are mocks, never real SMS. */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { db } from "@workspace/db";
import { enqueueOrderCreated, NotificationFailure } from "../orderNotifications";
import { processOneCustomerOrderAlert, pickupSmsText } from "../customerOrderAlerts";
import { adjustCustomerCredit } from "../../payments/customerCredit";
vi.mock("@clerk/express",()=>({clerkClient:{users:{getUser:vi.fn()}}}));
const enabled=process.env.RUN_CUSTOMER_ALERT_INTEGRATION==="1";
const suffix=randomUUID().slice(0,8);
let pool:pg.Pool,tenant:number,otherTenant:number,customer:number,actor:number,otherCustomer:number;
const phone="+15550001111";
const sms=vi.fn(async (_phone:string,_body:string)=>"synthetic-message-id");
const verifySmsContact=vi.fn(async (_user:string,_phone:string)=>true);
const providers={sms,verifySmsContact};
async function order(options:{paid?:boolean;capture?:boolean;delivery?:boolean;old?:boolean;other?:boolean;payment?:string;sandbox?:boolean}={}) {
  const t=options.other?otherTenant:tenant,c=options.other?otherCustomer:customer;
  const method=options.payment??(options.paid?"paypal":"cash");
  const result=await pool.query<{id:number;created_at:Date}>(`INSERT INTO orders(tenant_id,customer_id,subtotal,tax,total,status,payment_status,fulfillment_status,payment_method,selected_payment_method,delivery_method,created_at)
    VALUES($1,$2,10,0,10,'submitted',$3,'submitted',$4,$4,$5,now()-CASE WHEN $6 THEN interval '2 days' ELSE interval '0' END) RETURNING id,created_at`,
    [t,c,options.paid?"paid":"unpaid",method,options.delivery?"delivery":"pickup",options.old??false]);
  const o=result.rows[0]!;
  if(options.capture){
    const a=await pool.query<{id:number}>(`INSERT INTO payment_attempts(tenant_id,order_id,provider,provider_environment,idempotency_key,requested_amount,requested_currency,state)
     VALUES($1,$2,'paypal',$4,$3,10,'USD','captured') RETURNING id`,[t,o.id,`test-${suffix}-${o.id}`,options.sandbox?'sandbox':'live']);
    await pool.query(`INSERT INTO payment_captures(tenant_id,payment_attempt_id,provider,provider_environment,provider_capture_id,amount,currency,state,captured_at)
     VALUES($1,$2,'paypal',$4,$3,10,'USD','completed',now())`,[t,a.rows[0]!.id,`test-capture-${suffix}-${o.id}`,options.sandbox?'sandbox':'live']);
  }
  await db.transaction(tx=>enqueueOrderCreated(tx,t,o.id,o.created_at));
  return {...o,t,c};
}
async function ready(id:number){
  return (await pool.query<{ready_at:Date}>(`UPDATE orders SET status='ready',fulfillment_status='ready',ready_at=now() WHERE id=$1 RETURNING ready_at`,[id])).rows[0]!.ready_at;
}
async function group(id:number,key:string,method:string,status:string){
  await pool.query(`INSERT INTO order_fulfillment_groups(tenant_id,order_id,group_key,provider,inventory_owner_snapshot,fulfillment_origin_snapshot,method,destination_snapshot,merchandise_subtotal,total,tax_snapshot,status)
   VALUES($1,$2,$3,'alavont','alavont','{}',$4,'{}',5,5,'{}',$5)`,[tenant,id,key,method,status]);
}
async function due(id:number,kind:string){await pool.query("UPDATE customer_order_alert_jobs SET due_at=now()-interval '1 second' WHERE order_id=$1 AND kind=$2",[id,kind]);}
async function job(id:number,kind:string){return (await pool.query("SELECT * FROM customer_order_alert_jobs WHERE order_id=$1 AND kind=$2",[id,kind])).rows[0];}
async function notices(id:number){return (await pool.query("SELECT user_id,title,message,resource_output FROM notifications WHERE resource_output='order' AND resource_id=$1 ORDER BY id",[id])).rows;}
async function drain(t=tenant){while(await processOneCustomerOrderAlert(pool,providers,{smsEnabled:true,tenantFilter:t})){/* drain each claimed synthetic job */}}
(enabled?describe:describe.skip)("customer notification lifecycle",()=>{
  beforeAll(async()=>{
    expect(process.env.DATABASE_URL).toMatch(/(?:localhost|127\.0\.0\.1):\d+\/myorder_p0_owner_approval_(customer_alert|checkout)_ci/);
    pool=new pg.Pool({connectionString:process.env.DATABASE_URL,ssl:false,max:6});
    [tenant,otherTenant]=(await pool.query("INSERT INTO tenants(name,slug,status) VALUES($1,$2,'active'),($3,$4,'active') RETURNING id",["Customer alerts A",`customer-a-${suffix}`,"Customer alerts B",`customer-b-${suffix}`])).rows.map(r=>r.id);
    async function user(t:number,role:string,label:string){
      const email=`${label}-${suffix}@example.test`;
      return (await pool.query("INSERT INTO users(clerk_id,email,normalized_email,role,tenant_id,status,is_active,identity_status,provisioning_status,contact_phone,notification_preferences) VALUES($1,$2,$2,$3,$4,'approved',true,'verified','active',$5,$6) RETURNING id",[`synthetic-${label}-${suffix}`,email,role,t,phone,JSON.stringify({smsTexts:true,pickupReminderSms:true,inAppAlerts:true})])).rows[0]!.id;
    }
    customer=await user(tenant,"user","customer");actor=await user(tenant,"admin","actor");otherCustomer=await user(otherTenant,"user","other");
    await pool.query("INSERT INTO tenant_settings(tenant_id,timezone) VALUES($1,'America/Los_Angeles'),($2,'America/New_York')",[tenant,otherTenant]);
    await pool.query("INSERT INTO order_notification_settings(tenant_id,sms_enabled,light_enabled) VALUES($1,true,false),($2,true,false)",[tenant,otherTenant]);
  });
  afterAll(async()=>{await pool?.end();});
  it("places one alert; queues ten-minute in-app and twenty-minute text; dispatches only once under concurrent drain",async()=>{
    const o=await order({paid:true,capture:true});
    await db.transaction(tx=>enqueueOrderCreated(tx,tenant,o.id,o.created_at));
    expect(await notices(o.id)).toHaveLength(1);
    const timestamp=await ready(o.id);
    expect(await ready(o.id)).toEqual(timestamp);
    expect(await notices(o.id)).toHaveLength(2);
    expect((await job(o.id,"pickup_reminder")).due_at.getTime()-timestamp.getTime()).toBe(600000);
    expect((await job(o.id,"pickup_sms")).due_at.getTime()-timestamp.getTime()).toBe(1200000);
    await drain();expect(sms).not.toHaveBeenCalled();
    await due(o.id,"pickup_reminder");
    await Promise.all([drain(),drain()]);expect(await notices(o.id)).toHaveLength(3);
    await due(o.id,"pickup_sms");
    await Promise.all([drain(),drain()]);expect(sms).toHaveBeenCalledTimes(1);
    expect(sms).toHaveBeenCalledWith(phone,pickupSmsText(o.id,timestamp,"America/Los_Angeles"));
    expect((await job(o.id,"pickup_sms")).state).toBe("succeeded");
    expect((await notices(o.id)).every(n=>n.user_id===customer)).toBe(true);
  });
  it("suppresses closed, canceled, delivery, historical, unpaid digital and unpaid cash texts",async()=>{
    sms.mockClear();
    for(const status of ["closed","cancelled"]){
      const o=await order({paid:true,capture:true});await ready(o.id);
      await pool.query("UPDATE orders SET status=$2 WHERE id=$1",[o.id,status]);
      await due(o.id,"pickup_reminder");await due(o.id,"pickup_sms");await drain();
      expect(await notices(o.id)).toHaveLength(2);expect((await job(o.id,"pickup_sms")).state).toBe("skipped");
    }
    const delivery=await order({paid:true,capture:true,delivery:true});await ready(delivery.id);expect(await job(delivery.id,"pickup_sms")).toBeUndefined();
    const mixed=await order({paid:true,capture:true});await group(mixed.id,"local","pickup","ready");await group(mixed.id,"other","uber_direct","submitted");await ready(mixed.id);
    expect(await job(mixed.id,"pickup_sms")).toBeUndefined();
    const partial=await order({paid:true,capture:true});await group(partial.id,"local-1","pickup","ready");await group(partial.id,"local-2","pickup","preparing");await ready(partial.id);
    expect(await job(partial.id,"pickup_sms")).toBeUndefined();
    const historic=await order({old:true});await ready(historic.id);expect(await notices(historic.id)).toHaveLength(0);
    const digital=await order({payment:"paypal"});await ready(digital.id);expect(await notices(digital.id)).toHaveLength(0);
    const cash=await order();await ready(cash.id);await due(cash.id,"pickup_reminder");await due(cash.id,"pickup_sms");await drain();
    expect(await notices(cash.id)).toHaveLength(3);expect((await job(cash.id,"pickup_sms")).failure_class).toBe("payment_unverified");
    expect(sms).not.toHaveBeenCalled();
  });
  it("requires verified payment evidence and opt-in; never resends an uncertain or expired leased SMS",async()=>{
    sms.mockClear();
    const o=await order({paid:true});await ready(o.id);await due(o.id,"pickup_sms");await drain();
    expect((await job(o.id,"pickup_sms")).failure_class).toBe("payment_unverified");
    const sandbox=await order({paid:true,capture:true,sandbox:true});await ready(sandbox.id);await due(sandbox.id,"pickup_sms");await drain();
    expect((await job(sandbox.id,"pickup_sms")).failure_class).toBe("payment_unverified");
    const unverified=await order({paid:true,capture:true});await ready(unverified.id);await due(unverified.id,"pickup_sms");
    verifySmsContact.mockResolvedValueOnce(false);await drain();expect((await job(unverified.id,"pickup_sms")).failure_class).toBe("phone_not_verified");
    const defaultOnly=await order({paid:true,capture:true});await ready(defaultOnly.id);await due(defaultOnly.id,"pickup_sms");
    await pool.query("UPDATE users SET notification_preferences=$2 WHERE id=$1",[customer,JSON.stringify({smsTexts:true,inAppAlerts:true})]);await drain();
    expect((await job(defaultOnly.id,"pickup_sms")).failure_class).toBe("sms_consent_or_contact_missing");
    const optedOut=await order({paid:true,capture:true});await ready(optedOut.id);await due(optedOut.id,"pickup_sms");
    await pool.query("UPDATE users SET notification_preferences=$2 WHERE id=$1",[customer,JSON.stringify({smsTexts:false,inAppAlerts:true})]);await drain();
    expect((await job(optedOut.id,"pickup_sms")).failure_class).toBe("sms_consent_or_contact_missing");
    await pool.query("UPDATE users SET notification_preferences=$2 WHERE id=$1",[customer,JSON.stringify({smsTexts:true,pickupReminderSms:true,inAppAlerts:true})]);
    const uncertain=await order({paid:true,capture:true});await ready(uncertain.id);await due(uncertain.id,"pickup_sms");
    sms.mockRejectedValueOnce(new NotificationFailure("uncertain"));await drain();await drain();
    expect(sms).toHaveBeenCalledTimes(1);expect((await job(uncertain.id,"pickup_sms")).state).toBe("uncertain");
    const lease=await order({paid:true,capture:true});await ready(lease.id);await due(lease.id,"pickup_sms");
    await pool.query("UPDATE customer_order_alert_jobs SET state='processing',lease_until=now()-interval '1 second' WHERE order_id=$1 AND kind='pickup_sms'",[lease.id]);
    await drain();expect((await job(lease.id,"pickup_sms")).state).toBe("uncertain");expect(sms).toHaveBeenCalledTimes(1);
  });
  it("keeps tenant work separate and credit additions unique by the ledger idempotency key",async()=>{
    sms.mockClear();
    const o=await order({other:true,paid:true,capture:true});await ready(o.id);await due(o.id,"pickup_sms");
    await drain();expect(sms).not.toHaveBeenCalled();expect((await job(o.id,"pickup_sms")).state).toBe("queued");
    await drain(otherTenant);expect(sms).toHaveBeenCalledTimes(1);
    expect((await notices(o.id)).every(n=>n.user_id===otherCustomer)).toBe(true);
    const input={tenantId:tenant,customerId:customer,actorUserId:actor,amountCents:1250,reason:"Synthetic goodwill",idempotencyKey:`credit-${suffix}`};
    await db.transaction(tx=>adjustCustomerCredit(tx,input));await db.transaction(tx=>adjustCustomerCredit(tx,input));
    await db.transaction(tx=>adjustCustomerCredit(tx,{...input,idempotencyKey:`debit-${suffix}`,amountCents:-100}));
    const result=await pool.query("SELECT title,message,user_id FROM notifications WHERE resource_output='customer_credit' AND user_id IN ($1,$2)",[customer,otherCustomer]);
    expect(result.rows).toHaveLength(1);expect(result.rows[0]).toEqual(expect.objectContaining({user_id:customer,title:"Customer Credit added: $12.50",message:expect.stringContaining("Synthetic goodwill")}));
  });
});
