import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";

const databaseUrl=process.env.MYORDER_CHECKOUT_DATABASE_URL;
describe.skipIf(!databaseUrl)("Zappy campaigns on isolated PostgreSQL",()=>{
  let database:typeof import("@workspace/db");
  let campaignApi:typeof import("../../lib/zappyCampaigns");
  let tenantOne:number,tenantTwo:number,userOne:number,userTwo:number,otherUser:number;
  const step={emoji:"⚡",title:"Synthetic launch",body:"Welcome to the test store.",cta:"Continue"};
  const now=()=>new Date(Date.now()+1000);
  const past=(minutes=5)=>new Date(Date.now()-minutes*60000);
  const future=(minutes=5)=>new Date(Date.now()+minutes*60000);
  async function create(kind:"intro"|"announcement",repeatCount:number|null,startsAt=past(),endsAt:Date|null=kind==="intro"?null:future()){
    return (await campaignApi.createCampaign({tenantId:tenantOne,actorId:userOne,kind,steps:[step],startsAt,endsAt,repeatCount}))!;
  }
  async function claim(user=userOne,tenant=tenantOne,session=randomUUID(),login=now()){
    return campaignApi.claimCampaign(tenant,user,campaignApi.hashSession(session),login);
  }
  beforeAll(async()=>{
    const url=new URL(databaseUrl!);
    if(!["localhost","127.0.0.1"].includes(url.hostname)||!url.pathname.startsWith("/myorder_p0_owner_approval_"))
      throw Error("Expected disposable MyOrder PostgreSQL");
    process.env.DATABASE_URL=databaseUrl;
    process.env.DB_SSL="false";
    database=await import("@workspace/db");
    campaignApi=await import("../../lib/zappyCampaigns");
    const {db}=database;
    const getId=async (query:ReturnType<typeof sql>)=>Number((await db.execute(query)).rows[0]?.id);
    tenantOne=await getId(sql`INSERT INTO tenants(name,slug,status) VALUES ('Zappy fixture',${randomUUID()},'active') RETURNING id`);
    tenantTwo=await getId(sql`INSERT INTO tenants(name,slug,status) VALUES ('Zappy other fixture',${randomUUID()},'active') RETURNING id`);
    userOne=await getId(sql`INSERT INTO users(clerk_id,tenant_id,status,role) VALUES (${randomUUID()},${tenantOne},'approved','user') RETURNING id`);
    userTwo=await getId(sql`INSERT INTO users(clerk_id,tenant_id,status,role) VALUES (${randomUUID()},${tenantOne},'approved','user') RETURNING id`);
    otherUser=await getId(sql`INSERT INTO users(clerk_id,tenant_id,status,role) VALUES (${randomUUID()},${tenantTwo},'approved','user') RETURNING id`);
  });
  afterAll(async()=>{
    if(!database)return;
    const {db,pool}=database;
    await db.execute(sql`DELETE FROM zappy_campaigns WHERE tenant_id IN (${tenantOne},${tenantTwo})`);
    await db.execute(sql`DELETE FROM users WHERE tenant_id IN (${tenantOne},${tenantTwo})`);
    await db.execute(sql`DELETE FROM tenants WHERE id IN (${tenantOne},${tenantTwo})`);
    await pool.end();
  });

  it("deduplicates a scheduled campaign retry and rejects cross-tenant or modified payload",async()=>{
    const campaignId=randomUUID(),startsAt=future(),endsAt=future(10);
    const input={campaignId,tenantId:tenantOne,actorId:userOne,kind:"announcement" as const,steps:[step],startsAt,endsAt,repeatCount:2};
    const first=await campaignApi.createCampaign(input);
    expect(first?.id).toBe(campaignId);
    expect((await campaignApi.createCampaign(input))?.id).toBe(campaignId);
    expect(await campaignApi.createCampaign({...input,repeatCount:3})).toBeUndefined();
    expect(await campaignApi.createCampaign({...input,tenantId:tenantTwo,actorId:otherUser})).toBeUndefined();
    await campaignApi.cancelCampaign(tenantOne,campaignId);
  });
  it("enforces scheduled start, campaign creation and login boundaries and cancellation",async()=>{
    const futureIntro=await create("intro",1,future());
    expect(await claim()).toBeNull();
    expect(await campaignApi.cancelCampaign(tenantTwo,futureIntro.id)).toBe(false);
    expect(await campaignApi.cancelCampaign(tenantOne,futureIntro.id)).toBe(true);
    const intro=await create("intro",1);
    expect(await claim(userOne,tenantOne,randomUUID(),past(10))).toBeNull();
    expect(await claim(userOne,tenantOne,randomUUID(),past(1))).toBeNull();
    expect((await claim())?.id).toBe(intro.id);
    expect(await claim()).toBeNull();
    expect((await claim(userTwo))?.id).toBe(intro.id);
    expect(await claim(otherUser,tenantOne)).toBeNull();
    expect(await claim(otherUser,tenantTwo)).toBeNull();
    await campaignApi.cancelCampaign(tenantOne,intro.id);
  });
  it("caps concurrent cross-device presentations and deduplicates replay in the same login",async()=>{
    const intro=await create("intro",3,past(1));
    const session=randomUUID();
    const duplicate=await Promise.all(Array.from({length:4},()=>claim(userOne,tenantOne,session)));
    expect(duplicate.filter(Boolean)).toHaveLength(1);
    const concurrent=await Promise.all(Array.from({length:7},()=>claim()));
    expect(concurrent.filter(Boolean)).toHaveLength(2);
    expect(await claim()).toBeNull();
    const {rows}=await database.db.execute(sql`SELECT show_count FROM zappy_campaign_recipients WHERE tenant_id=${tenantOne} AND campaign_id=${intro.id}::uuid AND user_id=${userOne}`);
    expect(rows[0]?.show_count).toBe(3);
    await campaignApi.cancelCampaign(tenantOne,intro.id);
  });
  it("supports every-login announcements, permanent acknowledgement, expiration and other-account isolation",async()=>{
    const expired=await create("announcement",null,past(10),past(1));
    const announcement=await create("announcement",null);
    expect(await campaignApi.acknowledgeCampaign(tenantOne,userTwo,announcement.id)).toBe(false);
    const session=randomUUID();
    expect((await claim(userOne,tenantOne,session))?.id).toBe(announcement.id);
    expect(await claim(userOne,tenantOne,session)).toBeNull();
    expect((await claim())?.id).toBe(announcement.id);
    expect(await campaignApi.acknowledgeCampaign(tenantTwo,otherUser,announcement.id)).toBe(false);
    expect(await campaignApi.acknowledgeCampaign(tenantOne,userOne,announcement.id)).toBe(true);
    expect(await campaignApi.acknowledgeCampaign(tenantOne,userOne,announcement.id)).toBe(true);
    expect(await claim()).toBeNull();
    expect((await claim(userTwo))?.id).toBe(announcement.id);
    expect((await campaignApi.listCampaigns(tenantTwo)).find(c=>c.id===expired.id)).toBeUndefined();
    await campaignApi.cancelCampaign(tenantOne,announcement.id);
  });
  it("does not resurrect an older intro after a newly launched version is exhausted",async()=>{
    const older=await create("intro",3,past(3));
    const newer=await create("intro",2,past(1));
    expect((await claim())?.id).toBe(newer.id);
    expect((await claim())?.id).toBe(newer.id);
    expect(await claim()).toBeNull();
    await campaignApi.cancelCampaign(tenantOne,newer.id);
    expect(await claim()).toBeNull();
    await campaignApi.cancelCampaign(tenantOne,older.id);
  });
});
