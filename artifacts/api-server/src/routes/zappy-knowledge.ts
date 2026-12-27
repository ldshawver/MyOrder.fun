import { db,tenantsTable } from "@workspace/db";
import { and,eq,asc } from "drizzle-orm";
import { hasPermission } from "../lib/roles";
import { Router } from "express";
import { z } from "zod/v4";
import { requireAuth,loadDbUser,requireDbUser,requireApproved,requireRole } from "../lib/auth";
import { requireTenantContext } from "../lib/tenantContext";
import { loadCashDiscountFaq,loadStoreHoursFaq } from "../lib/zappyStoreFaq";
import { programmedFaq } from "../lib/zappyProgrammedFaq";
import { buildKnowledgeRegistry } from "../lib/adiKnowledge";
import { createKnowledge,knowledgeHistory,knowledgeInput,listKnowledge,starterSuggestions,transitionKnowledge } from "../lib/zappyKnowledge";
const router=Router();
const prefix="/admin/zappy-knowledge";
// Discover management scope from authenticated database identity, not a
// client-selected tenant or an untrusted organization identifier.
router.get("/admin/zappy-tenant-options",requireAuth,loadDbUser,requireDbUser,requireApproved,requireRole("global_admin","admin","supervisor"),async(req,res)=>{
  res.set("Cache-Control","no-store");
  if(Object.keys(req.query).length){res.status(400).json({error:"Unexpected tenant selection input"});return;}
  const actor=req.dbUser!;
  try{
    const [own]=actor.tenantId==null?[]:await db.select({id:tenantsTable.id,name:tenantsTable.name}).from(tenantsTable).where(and(eq(tenantsTable.id,actor.tenantId),eq(tenantsTable.status,"active"))).limit(1);
    if(!(await hasPermission(actor,"platform.tenants.view"))){res.json({tenants:own?[own]:[],ownTenantId:own?.id??null});return;}
    try{
      const tenants=await db.select({id:tenantsTable.id,name:tenantsTable.name}).from(tenantsTable).where(eq(tenantsTable.status,"active")).orderBy(asc(tenantsTable.name),asc(tenantsTable.id)).limit(501);
      if(tenants.length>500){res.status(422).json({error:"Too many active tenants to list. Contact platform support."});return;}
      res.json({tenants:own&&!tenants.some(t=>t.id===own.id)?[own,...tenants]:tenants,ownTenantId:own?.id??null});
    }catch{
      if(!own){res.status(503).json({error:"Unable to load authorized tenants. Try again."});return;}
      res.json({tenants:[own],ownTenantId:own.id,warning:"Other authorized tenants could not be loaded. You may manage your current tenant or retry."});
    }
  }catch{res.status(503).json({error:"Unable to load authorized tenants. Try again."});}
});
router.use(prefix,requireAuth,loadDbUser,requireDbUser,requireApproved,requireRole("global_admin","admin","supervisor"),requireTenantContext,(req,res,next)=>{
  res.set("Cache-Control","no-store");
  if(req.method==="POST" && (!req.is("application/json") || !req.get("Authorization")?.startsWith("Bearer ") || req.get("Sec-Fetch-Site")==="cross-site")){res.status(400).json({error:"Invalid request"});return;}
  next();
});
router.get(prefix,async(req,res)=>{
  const entries=await listKnowledge(req.authorizedTenantId!);
  // Dynamic cash discounts are not represented by an unknown/default value in the admin registry.
  const registry=buildKnowledgeRegistry().map(item=>item.id==="cash_discount"?{...item,statement:"Read from the selected tenant's live settings when Zappy answers."}:item);
  const faq=await Promise.all(programmedFaq.map(async item=>({...item,answer:item.dynamic==="hours"?await loadStoreHoursFaq(req.authorizedTenantId!):item.dynamic==="cash_discount"?await loadCashDiscountFaq(req.authorizedTenantId!):item.answer})));
  res.json({registry,programmedFaq:faq,starters:starterSuggestions,entries:entries.slice(0,500),truncated:entries.length>500});
});
router.get(prefix+"/:id/history",async(req,res)=>{
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success){res.status(400).json({error:"Invalid entry"});return;}
  const versions=await knowledgeHistory(req.authorizedTenantId!,id.data);
  if(!versions.length){res.status(404).json({error:"Unknown entry"});return;}
  res.json({versions});
});
router.post(prefix,async(req,res)=>{
  const input=knowledgeInput.safeParse(req.body);
  if(!input.success){res.status(400).json({error:"Provide generic question and answer; remove personal data, payment details, credentials and instructions."});return;}
  res.status(201).json({entry:await createKnowledge(req.authorizedTenantId!,req.dbUser!.id,"admin",input.data)});
});
const command=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("edit"),version:z.number().int().positive(),content:knowledgeInput}),
  z.strictObject({action:z.literal("publish"),version:z.number().int().positive(),reviewed:z.literal(true)}),
  z.strictObject({action:z.literal("disable"),version:z.number().int().positive()}),
]);
router.post(prefix+"/:id",async(req,res)=>{
  const id=z.uuid().safeParse(req.params.id); const input=command.safeParse(req.body);
  if(!id.success||!input.success){res.status(400).json({error:"Invalid action; review the generic FAQ before publishing."});return;}
  const c=input.data;
  const result=await transitionKnowledge(req.authorizedTenantId!,req.dbUser!.id,id.data,c.version,c.action,c.action==="edit"?c.content:undefined);
  if(result.error!==undefined){res.status(result.error).json({error:"Entry unavailable or changed. Reload before trying again."});return;}
  res.json({entry:result.row});
});
export default router;
