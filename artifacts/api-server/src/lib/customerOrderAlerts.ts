import pg from "pg";
import { logger } from "./logger";
import { NotificationFailure, sendStaffSms, verifyClerkSmsContact } from "./orderNotifications";

const { Pool } = pg;
const POLL_MS = 5_000;
const MAX_ATTEMPTS = 5;
type Job = { id:string; tenant_id:number; order_id:number; customer_id:number; kind:"pickup_reminder"|"pickup_sms"; ready_at:Date; attempts:number };
type EligibleOrder = { clerk_id:string; contact_phone:string|null; notification_preferences:Record<string,unknown>|null; timezone:string|null; ready_at:Date; paid_verified:boolean; sms_enabled:boolean|null };
export type CustomerAlertProviders = {
  sms: (phone:string,body:string)=>Promise<string>;
  verifySmsContact: (clerkId:string,phone:string)=>Promise<boolean>;
};
export function pickupSmsText(orderId:number, readyAt:Date, timezone:string):string {
  const time = new Intl.DateTimeFormat("en-US",{timeZone:timezone,hour:"numeric",minute:"2-digit",hour12:true}).format(readyAt).replace(/\s+/g," ").toLowerCase();
  return `Friendly reminder, if you haven’t picked up your order yet, Order #${orderId} was ready at ${time}. Please follow the pickup instructions and pickup your order. Thank you! If you have picked it up, please ignore this automated message.`;
}

async function finish(client:pg.Pool|pg.PoolClient,job:Job,state:string,failure:string|null=null) {
  await client.query(`UPDATE customer_order_alert_jobs SET state=$2,failure_class=$3,lease_until=NULL,
    completed_at=CASE WHEN $2='queued' THEN NULL ELSE now() END,
    due_at=CASE WHEN $2='queued' THEN now()+($4::int * interval '1 second') ELSE due_at END
    WHERE id=$1 AND state='processing'`,[job.id,state,failure,Math.min(60,2**job.attempts)]);
}

export async function processOneCustomerOrderAlert(
  pool:pg.Pool, providers:CustomerAlertProviders,
  options:{smsEnabled:boolean; tenantFilter?:number}={smsEnabled:false},
):Promise<boolean> {
  // Never replay an ambiguous SMS lease. In-app work commits together with
  // its notification, so only its uncommitted expired lease may retry.
  await pool.query(`UPDATE customer_order_alert_jobs SET state='uncertain',failure_class='expired_sms_lease',lease_until=NULL,completed_at=now()
      WHERE kind='pickup_sms' AND state='processing' AND lease_until<now() AND ($1::int IS NULL OR tenant_id=$1)`,[options.tenantFilter??null]);
  await pool.query(`UPDATE customer_order_alert_jobs SET state='skipped',failure_class='expired_reminder',lease_until=NULL,completed_at=now()
      WHERE expires_at<=now() AND (state='queued' OR (state='processing' AND kind='pickup_reminder' AND lease_until<now()))
      AND ($1::int IS NULL OR tenant_id=$1)`,[options.tenantFilter??null]);
  const leased=await pool.query<Job>(`UPDATE customer_order_alert_jobs SET state='processing',attempts=attempts+1,lease_until=now()+interval '30 seconds'
    WHERE id=(SELECT id FROM customer_order_alert_jobs WHERE kind IN ('pickup_reminder','pickup_sms')
      AND (state='queued' OR (state='processing' AND kind='pickup_reminder' AND lease_until<now()))
      AND due_at<=now() AND expires_at>now() AND ($1::int IS NULL OR tenant_id=$1)
      ORDER BY due_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,[options.tenantFilter??null]);
  const job=leased.rows[0]; if(!job)return false;
  const client=await pool.connect();
  let dispatchStarted=false;
  try {
    await client.query("BEGIN");
    // Lock the exact order, job and account until provider dispatch returns.
    // Close/fulfillment mutations to that order cannot race a stale read.
    const result=await client.query<EligibleOrder>(`SELECT u.clerk_id,u.contact_phone,u.notification_preferences,t.timezone,o.ready_at,s.sms_enabled,
      (o.payment_status='paid' AND o.total>0 AND
        NOT EXISTS (SELECT 1 FROM payment_attempts pa JOIN payment_captures pc ON pc.payment_attempt_id=pa.id AND pc.tenant_id=pa.tenant_id
          JOIN payment_refunds pr ON pr.payment_capture_id=pc.id AND pr.tenant_id=pc.tenant_id
          WHERE pa.tenant_id=o.tenant_id AND pa.order_id=o.id AND pr.state NOT IN ('failed','rejected'))
        AND (
          (o.payment_method LIKE '%paypal%' AND
            COALESCE((SELECT sum(pc.amount) FROM payment_captures pc JOIN payment_attempts pa ON pa.id=pc.payment_attempt_id AND pa.tenant_id=pc.tenant_id
              WHERE pa.tenant_id=o.tenant_id AND pa.order_id=o.id AND pc.state='completed' AND pc.currency='USD' AND pc.provider_environment='live'),0)>0
            AND o.total <= COALESCE((SELECT sum(pc.amount) FROM payment_captures pc JOIN payment_attempts pa ON pa.id=pc.payment_attempt_id AND pa.tenant_id=pc.tenant_id
              WHERE pa.tenant_id=o.tenant_id AND pa.order_id=o.id AND pc.state='completed' AND pc.currency='USD' AND pc.provider_environment='live'),0)
              + COALESCE((SELECT -sum(l.amount) FROM customer_credit_ledger l WHERE l.tenant_id=o.tenant_id AND l.order_id=o.id AND l.customer_id=o.customer_id AND l.entry_type='payment_consumption'),0))
          OR (o.payment_method='customer_credit' AND o.total <= COALESCE((SELECT -sum(l.amount) FROM customer_credit_ledger l
            WHERE l.tenant_id=o.tenant_id AND l.order_id=o.id AND l.customer_id=o.customer_id AND l.entry_type='payment_consumption'),0))
          OR (o.payment_method IN ('cash','customer_credit+cash') AND o.total <= COALESCE((SELECT sum(c.amount) FROM cash_ledger_entries c WHERE c.tenant_id=o.tenant_id AND c.order_id=o.id AND c.entry_type='cash_sale_closeout'),0)
            + COALESCE((SELECT -sum(l.amount) FROM customer_credit_ledger l WHERE l.tenant_id=o.tenant_id AND l.order_id=o.id AND l.customer_id=o.customer_id AND l.entry_type='payment_consumption'),0))
        )) AS paid_verified
      FROM customer_order_alert_jobs j JOIN orders o ON o.id=j.order_id AND o.tenant_id=j.tenant_id AND o.customer_id=j.customer_id
      JOIN users u ON u.id=j.customer_id AND u.tenant_id=j.tenant_id
      LEFT JOIN tenant_settings t ON t.tenant_id=j.tenant_id LEFT JOIN order_notification_settings s ON s.tenant_id=j.tenant_id
      WHERE j.id=$1 AND j.state='processing' AND j.expires_at>clock_timestamp()
        AND o.ready_at=j.ready_at AND customer_order_is_pickup_ready(o)
        AND u.role IN ('user','customer','normal_user') AND u.status='approved' AND u.is_active=true AND u.clerk_id NOT LIKE 'pending%'
      FOR UPDATE OF o,j FOR SHARE OF u`,[job.id]);
    const order=result.rows[0];
    if(!order){await finish(client,job,"skipped","order_or_customer_ineligible");}
    else if(job.kind==="pickup_reminder"){
      if(order.notification_preferences?.inAppAlerts===false){await finish(client,job,"skipped","opted_out");}
      else{
        await client.query(`INSERT INTO notifications(user_id,type,title,message,resource_output,resource_id)
          VALUES($1,'order_status',$2,$3,'order',$4)`,[job.customer_id,`Reminder: order #${job.order_id} is ready`,"Your order is still waiting for pickup. Open your order and follow the pickup instructions.",job.order_id]);
        await finish(client,job,"succeeded");
      }
    }else if(!options.smsEnabled||!(await client.query<{sms_enabled:boolean}>("SELECT sms_enabled FROM order_notification_settings WHERE tenant_id=$1 FOR SHARE",[job.tenant_id])).rows[0]?.sms_enabled){await finish(client,job,"skipped","sms_disabled");}
    else if(!order.paid_verified){await finish(client,job,"skipped","payment_unverified");}
    else if(order.notification_preferences?.smsTexts!==true||order.notification_preferences?.pickupReminderSms!==true||!order.contact_phone||!/^\+[1-9]\d{7,14}$/.test(order.contact_phone)){
      await finish(client,job,"skipped","sms_consent_or_contact_missing");
    }else if(!await providers.verifySmsContact(order.clerk_id,order.contact_phone)){
      await finish(client,job,"skipped","phone_not_verified");
    }else{
      let message:string;
      try{message=pickupSmsText(job.order_id,order.ready_at,order.timezone??"America/Los_Angeles");}
      catch{await finish(client,job,"skipped","tenant_timezone_invalid");await client.query("COMMIT");return true;}
      dispatchStarted=true;
      try{await providers.sms(order.contact_phone,message);await finish(client,job,"succeeded");}
      catch(error){
        const kind=error instanceof NotificationFailure?error.classification:"uncertain";
        await finish(client,job,kind==="transient"&&job.attempts<MAX_ATTEMPTS?"queued":kind==="uncertain"?"uncertain":"failed",kind);
      }
    }
    await client.query("COMMIT");
  }catch{
    await client.query("ROLLBACK");
    // A failure after provider invocation can mean it accepted the SMS.
    // Only safe pre-dispatch failures may be retried.
    await finish(client,job,dispatchStarted?"uncertain":job.attempts<MAX_ATTEMPTS?"queued":"failed",dispatchStarted?"dispatch_uncertain":"database_error");
  }finally{client.release();}
  return true;
}

let timer:NodeJS.Timeout|null=null;
export function startCustomerOrderAlertWorker(
  providers:CustomerAlertProviders={sms:sendStaffSms,verifySmsContact:verifyClerkSmsContact},
){
  if(timer)return;
  // The in-app reminder does not depend on the external messaging switch.
  // External sends are explicitly production-only and honor the existing
  // worker/SMS flags without changing CSR notification behavior.
  const smsEnabled=process.env.NODE_ENV==="production"&&process.env.ORDER_NOTIFICATION_WORKER_ENABLED==="1"&&process.env.SMS_ENABLED==="true";
  const pool=new Pool({connectionString:process.env.DATABASE_URL,max:2,...(process.env.DB_SSL==="false"?{ssl:false}:{})});
  let running=false;
  timer=setInterval(async()=>{
    if(running)return;running=true;
    try{for(let i=0;i<5;i++)if(!await processOneCustomerOrderAlert(pool,providers,{smsEnabled}))break;}
    catch{logger.warn({event:"customer_order_alert_worker_failure"},"Customer reminder worker will retry");}
    finally{running=false;}
  },POLL_MS);
  timer.unref();
}
