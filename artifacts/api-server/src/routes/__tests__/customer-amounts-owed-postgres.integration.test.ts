import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {beforeAll,afterAll,describe,it,expect} from "vitest";
const url=process.env.MYORDER_CHECKOUT_DATABASE_URL;
const suite=url?describe:describe.skip;
suite("customer debt persistence and checkout locking (PostgreSQL)",()=>{
 let model:typeof import("@workspace/db");
 let credit:typeof import("../../payments/customerCredit");
 beforeAll(async()=>{
  const target=new URL(url!);
  if(!/^(localhost|127\.0\.0\.1|::1)$/.test(target.hostname)||!/^myorder_p0_owner_approval_/.test(target.pathname.slice(1))) throw new Error("Requires disposable local checkout database");
  process.env.DATABASE_URL=url;process.env.DB_SSL="false";
  model=await import("@workspace/db");credit=await import("../../payments/customerCredit");
 });
 afterAll(async()=>{await model?.pool.end();});
 async function fixture(){
  const unique=randomUUID();
  const [tenant]=await model.db.insert(model.tenantsTable).values({name:"Debt fixture",slug:`debt-${unique}`,status:"active"}).returning();
  const [customer]=await model.db.insert(model.usersTable).values({tenantId:tenant.id,clerkId:`debt-${unique}`,email:`${unique}@debt.invalid`,firstName:"Debt",role:"admin",status:"approved",isActive:true}).returning();
  return {tenantId:tenant.id,customerId:customer.id,actorUserId:customer.id};
 }
 async function adjust(f:Awaited<ReturnType<typeof fixture>>,amountCents:number,key=randomUUID()){
  return model.db.transaction(tx=>credit.adjustCustomerCredit(tx,{...f,amountCents,reason:"Documented test adjustment",idempotencyKey:key}));
 }
 it("applies migration 0091 without changing existing funds and enforces its constraint",async()=>{
  const client=await model.pool.connect();
  try {
   await client.query("BEGIN");
   await client.query("CREATE TEMP TABLE customer_credit_accounts(id integer,balance numeric(12,2),reserved_balance numeric(12,2)) ON COMMIT DROP");
   await client.query("INSERT INTO customer_credit_accounts VALUES (1,25.50,5.00)");
   await client.query(readFileSync(resolve(__dirname,"../../../../../lib/db/drizzle/0091_customer_amounts_owed.sql"),"utf8"));
   expect((await client.query("SELECT * FROM pg_temp.customer_credit_accounts")).rows[0]).toMatchObject({balance:"25.50",reserved_balance:"5.00",amount_owed:"0.00"});
   await expect(client.query("UPDATE pg_temp.customer_credit_accounts SET amount_owed=-1")).rejects.toMatchObject({code:"23514"});
  } finally {await client.query("ROLLBACK");client.release();}
 });
 it("persists debt, blocks ordering, and clears only after full repayment",async()=>{
  const f=await fixture();await adjust(f,-21206);
  const balance=await model.db.transaction(tx=>credit.getCustomerCreditBalance(tx,f.tenantId,f.customerId));
  expect(balance).toMatchObject({balance:0,available:0,amountOwed:21206});
  await expect(model.db.transaction(tx=>credit.assertCustomerCanOrder(tx,f.tenantId,f.customerId))).rejects.toMatchObject({status:402,code:"CUSTOMER_BALANCE_DUE"});
  await adjust(f,21205);
  await expect(model.db.transaction(tx=>credit.assertCustomerCanOrder(tx,f.tenantId,f.customerId))).rejects.toMatchObject({code:"CUSTOMER_BALANCE_DUE"});
  await adjust(f,1);
  await expect(model.db.transaction(tx=>credit.assertCustomerCanOrder(tx,f.tenantId,f.customerId))).resolves.toBeUndefined();
 });
 it("deduplicates concurrent retries and rejects a changed request under the same key",async()=>{
  const f=await fixture();const key=randomUUID();
  const results=await Promise.all([adjust(f,-1000,key),adjust(f,-1000,key)]);
  expect(results.filter(r=>r.idempotent)).toHaveLength(1);
  expect((await model.db.transaction(tx=>credit.getCustomerCreditBalance(tx,f.tenantId,f.customerId))).amountOwed).toBe(1000);
  await expect(adjust(f,-2000,key)).rejects.toMatchObject({code:"CREDIT_IDEMPOTENCY_CONFLICT"});
 });
 it("does not block or expose another tenant's customer",async()=>{
  const left=await fixture(),right=await fixture();await adjust(left,-100);
  await expect(model.db.transaction(tx=>credit.assertCustomerCanOrder(tx,right.tenantId,right.customerId))).resolves.toBeUndefined();
  await expect(adjust({...right,customerId:left.customerId},-100)).rejects.toThrow();
 });
 it("rolls back both debt and its ledger if an operation fails",async()=>{
  const f=await fixture();
  await expect(model.db.transaction(async tx=>{await credit.adjustCustomerCredit(tx,{...f,amountCents:-500,reason:"Test rollback",idempotencyKey:randomUUID()});throw new Error("Rollback");})).rejects.toThrow("Rollback");
  expect((await model.db.transaction(tx=>credit.getCustomerCreditBalance(tx,f.tenantId,f.customerId))).amountOwed).toBe(0);
 });
 it("protects an existing credit reservation when debt is added",async()=>{
  const f=await fixture();await adjust(f,2000);
  await model.pool.query("UPDATE customer_credit_accounts SET reserved_balance=10 WHERE tenant_id=$1 AND customer_id=$2",[f.tenantId,f.customerId]);
  await adjust(f,-3000);
  const balance=await model.db.transaction(tx=>credit.getCustomerCreditBalance(tx,f.tenantId,f.customerId));
  expect(balance).toMatchObject({balance:1000,reserved:1000,amountOwed:2000,available:0});
 });
 it("waits for an in-flight debt adjustment before allowing checkout",async()=>{
  const f=await fixture();let release!:()=>void;let saved!:()=>void;
  const ready=new Promise<void>(r=>{saved=r;});const gate=new Promise<void>(r=>{release=r;});
  const debit=model.db.transaction(async tx=>{await credit.adjustCustomerCredit(tx,{...f,amountCents:-100,reason:"Concurrent debt",idempotencyKey:randomUUID()});saved();await gate;});
  await ready;
  const checkout=model.db.transaction(tx=>credit.assertCustomerCanOrder(tx,f.tenantId,f.customerId));
  const checked=expect(checkout).rejects.toMatchObject({code:"CUSTOMER_BALANCE_DUE"});
  release();await debit;await checked;
 });
});
