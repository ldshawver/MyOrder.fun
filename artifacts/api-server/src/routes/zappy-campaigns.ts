import { Router, type IRouter, type Request, type Response } from "express";
import { clerkClient, getAuth } from "@clerk/express";
import { eq, and } from "drizzle-orm";
import { db, adminSettingsTable, tenantSettingsTable } from "@workspace/db";
import { z } from "zod";
import { requireAuth, loadDbUser, requireDbUser, requireRole, requireCustomerSelfServiceAccess, writeAuditLog } from "../lib/auth";
import { requireTenantContext } from "../lib/tenantContext";
import { getOrCreateSettings } from "./settings";
import { logger } from "../lib/logger";
import { acknowledgeCampaign, campaignInputSchema, cancelCampaign, claimCampaign, conciergeStepsSchema, containsProhibitedConciergeLanguage, createCampaign, hashSession, listCampaigns, parseSteps, resolveCampaignLocalTime } from "../lib/zappyCampaigns";

const router: IRouter = Router();
const admin = [requireAuth, loadDbUser, requireDbUser, requireRole("global_admin", "admin", "supervisor"), requireTenantContext];
const recipient = [requireAuth, loadDbUser, requireDbUser, requireCustomerSelfServiceAccess, requireTenantContext];

function noStore(res: Response) { res.set("Cache-Control", "no-store"); }
function failed(error: unknown, req: Request, res: Response) {
  logger.error({ error, tenantId: req.authorizedTenantId }, "Zappy campaign operation failed");
  res.status(500).json({error:"Zappy campaign operation failed. Please retry."});
}
function jsonWrite(req: Request, res: Response): boolean {
  if (!req.is("application/json") || !req.get("Authorization")?.startsWith("Bearer ") || req.get("Sec-Fetch-Site")==="cross-site") {
    res.status(400).json({error:"Invalid authenticated JSON request"}); return false;
  }
  return true;
}
async function timezone(tenantId: number) {
  const [row] = await db.select({ timezone: tenantSettingsTable.timezone }).from(tenantSettingsTable).where(eq(tenantSettingsTable.tenantId, tenantId)).limit(1);
  return row?.timezone ?? "America/Los_Angeles";
}
async function audit(req: Request, action: string, resourceId: string, metadata: Record<string, unknown>) {
  await writeAuditLog({ actorId:req.dbUser!.id, actorEmail:req.dbUser!.email, actorRole:req.dbUser!.role, tenantId:req.authorizedTenantId!, action, resourceType:"zappy_campaign",resourceId,metadata,ipAddress:req.ip });
}

router.get("/admin/concierge-steps", ...admin, async (req,res) => {
  noStore(res);
  try { res.json(parseSteps((await getOrCreateSettings({tenantId:req.authorizedTenantId!})).conciergeIntroSteps)); }
  catch(error) { failed(error,req,res); }
});
router.put("/admin/concierge-steps", ...admin, async (req,res) => {
  noStore(res);
  if (!jsonWrite(req,res)) return;
  const parsed = conciergeStepsSchema.safeParse(req.body);
  if (!parsed.success) {res.status(400).json({error:"Every intro step needs an emoji, title, body, and button label (1–8 steps).",issues:parsed.error.issues});return;}
  if (containsProhibitedConciergeLanguage(parsed.data)) {res.status(400).json({error:"Intro steps contain unsafe or prohibited marketplace language."});return;}
  try {
    const existing = await getOrCreateSettings({tenantId:req.authorizedTenantId!});
    const [updated] = await db.update(adminSettingsTable).set({conciergeIntroSteps:JSON.stringify(parsed.data),updatedAt:new Date()})
      .where(and(eq(adminSettingsTable.id,existing.id),eq(adminSettingsTable.tenantId,req.authorizedTenantId!))).returning();
    if(!updated) {res.status(404).json({error:"Tenant settings not found"});return;}
    await audit(req,"settings.ai_concierge_steps_updated",String(updated.id),{stepCount:parsed.data.length});
    res.json(parseSteps(updated.conciergeIntroSteps));
  } catch(error) { failed(error,req,res); }
});

router.get("/admin/zappy-campaigns", ...admin, async (req,res) => {
  noStore(res);
  try { const tenantId=req.authorizedTenantId!;res.json({timezone:await timezone(tenantId),campaigns:await listCampaigns(tenantId)}); }
  catch(error) { failed(error,req,res); }
});
router.post("/admin/zappy-campaigns", ...admin, async (req,res) => {
  noStore(res);
  if(!jsonWrite(req,res)) return;
  const parsed=campaignInputSchema.safeParse(req.body);
  if(!parsed.success) {res.status(400).json({error:"Invalid campaign schedule or repeat settings",issues:parsed.error.issues});return;}
  try {
    const tenantId=req.authorizedTenantId!;
    const zone=await timezone(tenantId);
    const {requestId,kind,startsLocal,endsLocal,repeatCount,announcement,introDraft}=parsed.data;
    const startsAt=resolveCampaignLocalTime(startsLocal,zone);
    const endsAt=endsLocal?resolveCampaignLocalTime(endsLocal,zone):null;
    if(!startsAt || (endsLocal && !endsAt) || (endsAt && endsAt<=startsAt) || (endsAt && endsAt<=new Date())) {
      res.status(400).json({error:`Choose a valid, unambiguous schedule in ${zone}; end must follow start and still be upcoming.`});return;
    }
    const steps = kind==="intro"?parseSteps((await getOrCreateSettings({tenantId})).conciergeIntroSteps):[announcement!];
    if(kind==="intro" && JSON.stringify(steps)!==JSON.stringify(introDraft)) {
      res.status(409).json({error:"The saved intro changed. Reload and review the draft before scheduling."});return;
    }
    if(containsProhibitedConciergeLanguage(steps)) {res.status(400).json({error:"Campaign contains unsafe or prohibited marketplace language."});return;}
    const campaign=await createCampaign({campaignId:requestId,tenantId,actorId:req.dbUser!.id,kind,steps,startsAt,endsAt,repeatCount});
    if(!campaign) {res.status(409).json({error:"Campaign request already exists with different content. Refresh and review scheduled campaigns."});return;}
    await audit(req,"zappy.campaign_scheduled",campaign.id,{kind,startsAt:startsAt.toISOString(),endsAt:endsAt?.toISOString()??null,repeatCount});
    res.status(201).json(campaign);
  } catch(error) { failed(error,req,res); }
});
router.post("/admin/zappy-campaigns/:id/cancel", ...admin, async (req,res) => {
  noStore(res);
  if(!jsonWrite(req,res)) return;
  const id=z.string().uuid().safeParse(req.params.id);
  if(!id.success) {res.status(400).json({error:"Invalid campaign ID"});return;}
  try {
    if(!await cancelCampaign(req.authorizedTenantId!,id.data)) {res.status(404).json({error:"Campaign not found"});return;}
    await audit(req,"zappy.campaign_cancelled",id.data,{});
    res.json({cancelled:true});
  } catch(error) {failed(error,req,res);}
});

// Login identity is sourced only from Clerk verified session and our active
// tenant account. No caller-provided user, device, session ID or login time.
router.post("/zappy-campaigns/next", ...recipient, async (req,res) => {
  noStore(res);
  if(!jsonWrite(req,res)) return;
  const auth=getAuth(req);
  if(!auth?.sessionId || !auth.userId || auth.userId!==req.dbUser?.clerkId || req.dbUser.tenantId!==req.authorizedTenantId) {
    res.status(403).json({error:"A tenant member session is required"});return;
  }
  try {
    const session=await clerkClient.sessions.getSession(auth.sessionId);
    if(session.userId!==auth.userId || !Number.isFinite(session.createdAt) || session.status!=="active") {res.json({campaign:null});return;}
    const campaign=await claimCampaign(req.authorizedTenantId!,req.dbUser!.id,hashSession(auth.sessionId),new Date(session.createdAt));
    res.json({campaign:campaign?{id:campaign.id,kind:campaign.kind,steps:campaign.steps}:null});
  } catch(error) {failed(error,req,res);}
});
router.post("/zappy-campaigns/:id/acknowledge", ...recipient, async (req,res) => {
  noStore(res);
  if(!jsonWrite(req,res)) return;
  const id=z.string().uuid().safeParse(req.params.id);
  if(!id.success) {res.status(400).json({error:"Invalid campaign ID"});return;}
  if(req.dbUser?.tenantId!==req.authorizedTenantId) {res.status(403).json({error:"A tenant member session is required"});return;}
  try {
    if(!await acknowledgeCampaign(req.authorizedTenantId!,req.dbUser!.id,id.data)) {res.status(404).json({error:"Announcement not found"});return;}
    res.json({acknowledged:true});
  } catch(error) {failed(error,req,res);}
});
export default router;
