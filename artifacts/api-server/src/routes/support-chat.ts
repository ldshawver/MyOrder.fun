import { randomUUID } from "node:crypto";
import { auditLogsTable, db, labTechShiftsTable, ordersTable, supportEscalationJobs, supportMessages, supportThreads } from "@workspace/db";
import { and, asc, desc, eq, ne, or, sql } from "drizzle-orm";
import { Router, type ErrorRequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod/v4";
import { knowledgePrompt, knowledgeInput, createKnowledge, programmedAnswer } from "../lib/zappyKnowledge";
import { loadDbUser, requireApproved, requireAuth, requireDbUser } from "../lib/auth";
import { requirePermission } from "../lib/roles";
import { logger } from "../lib/logger";
import { requireTenantContext } from "../lib/tenantContext";
import { postChatCompletion, streamChatCompletion } from "../lib/zappyAiProvider";

const router = Router();
const prefix = "/support-chat";
const threadIdSchema = z.uuid();
const messageSchema = z.strictObject({ requestId: z.uuid(), body: z.string().trim().min(1).max(2000) });
const contextSchema = z.discriminatedUnion("subject", [
  z.strictObject({ subject: z.literal("general") }),
  z.strictObject({ subject: z.literal("checkout") }),
  z.strictObject({ subject: z.literal("order"), orderId: z.coerce.number().int().positive().max(2147483647) }),
]);
const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).nonempty(),
});
const empty = z.strictObject({});
const staffAccess = requirePermission("speed_order.use");
const writeLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: req => String(req.dbUser!.id),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many chat actions. Try again shortly." },
});

router.use(prefix, requireAuth, loadDbUser, requireDbUser, requireApproved, requireTenantContext, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.method === "POST" && (!req.is("application/json") || !req.get("Authorization")?.startsWith("Bearer ")
    || req.get("Sec-Fetch-Site") === "cross-site")) {
    res.status(400).json({ error: "Invalid chat request" });
    return;
  }
  next();
});

function ownedThread(tenantId: number, customerId: number, id: string) {
  return and(eq(supportThreads.tenantId, tenantId), eq(supportThreads.customerId, customerId), eq(supportThreads.id, id));
}

function scopedOrder(tenantId: number, customerId: number, id: number) {
  return db.select({ status: ordersTable.status, paymentStatus: ordersTable.paymentStatus }).from(ordersTable)
    .where(and(eq(ordersTable.tenantId, tenantId), eq(ordersTable.customerId, customerId), eq(ordersTable.id, id))).limit(1);
}

function chatView(thread: typeof supportThreads.$inferSelect, customer = true) {
  const { id, orderId, subject, state, updatedAt, escalationReason } = thread;
  return customer ? { id, orderId, subject, state, updatedAt, escalationReason }
    : { id, orderId, subject, state, updatedAt, escalationReason, claimantId: thread.claimantId };
}

async function queueEscalation(tx: typeof db, thread: typeof supportThreads.$inferSelect, reason: string) {
  const changed = await tx.update(supportThreads).set({ state: "queued", escalationReason: reason, updatedAt: new Date() })
    .where(and(eq(supportThreads.tenantId, thread.tenantId), eq(supportThreads.id, thread.id), eq(supportThreads.state, "assistant")))
    .returning({ id: supportThreads.id });
  if (!changed.length) return;
  // A new escalation after CSR release is a new cycle. Replays while the
  // thread is already queued never create another cycle or duplicate alerts.
  const escalationId = randomUUID();
  // The active-shift relationship is server-derived, tenant-scoped, and is
  // deliberately not taken from a browser or model instruction.
  await tx.execute(sql`INSERT INTO support_escalation_jobs
    (tenant_id,thread_id,escalation_id,recipient_user_id,recipient_shift_id,channel,next_attempt_at)
    SELECT ${thread.tenantId},${thread.id},${escalationId},s.tech_id,s.id,channel.kind,
      CASE WHEN channel.kind='sms' THEN now()+interval '120 seconds' ELSE now() END
    FROM lab_tech_shifts s JOIN users u ON u.id=s.tech_id AND u.tenant_id=s.tenant_id
    CROSS JOIN (VALUES ('push'),('sms')) AS channel(kind)
    WHERE s.tenant_id=${thread.tenantId} AND s.status='active' AND s.clocked_out_at IS NULL
      AND s.box_assignment_id IN ('sales-box-1','sales-box-2') AND u.is_active=true AND u.status='approved'
    ON CONFLICT (thread_id,escalation_id,recipient_user_id,recipient_shift_id,channel) DO NOTHING`);
}

async function cancelEscalation(tx: typeof db, threadId: string) {
  await tx.update(supportEscalationJobs).set({ state: "cancelled", updatedAt: new Date() })
    .where(and(eq(supportEscalationJobs.threadId, threadId), or(eq(supportEscalationJobs.state, "queued"), eq(supportEscalationJobs.state, "processing"))));
}

async function auditTransition(tx: typeof db, req: Express.Request, action: string, thread: typeof supportThreads.$inferSelect, metadata: Record<string, unknown> = {}) {
  await tx.insert(auditLogsTable).values({ tenantId: thread.tenantId, actorId: req.dbUser!.id, actorEmail: req.dbUser!.email ?? "", actorRole: req.dbUser!.role,
    action, resourceType: "support_thread", resourceId: thread.id, metadata: { orderId: thread.orderId, customerId: thread.customerId, ...metadata }, ipAddress: (req as { ip?: string }).ip ?? null });
}

async function transcript(threadId: string) {
  const rows = await db.select({
    id: supportMessages.id, sender: supportMessages.sender, body: supportMessages.body, createdAt: supportMessages.createdAt,
  }).from(supportMessages).where(eq(supportMessages.threadId, threadId)).orderBy(desc(supportMessages.id)).limit(80);
  return rows.reverse();
}

// The Concierge and embedded cart share one customer conversation. Legacy
// general/checkout threads remain distinct, readable and resumable; do not
// rewrite or combine transcripts (which could change order of CSR ownership).
function sharedCustomerScope(tenantId: number, customerId: number) {
  return and(eq(supportThreads.tenantId, tenantId), eq(supportThreads.customerId, customerId),
    or(eq(supportThreads.contextKey, "general"), eq(supportThreads.contextKey, "checkout")));
}

const sharedQuery = z.strictObject({ threadId: threadIdSchema.optional() });

router.get(prefix + "/customer/shared", async (req, res) => {
  const input = sharedQuery.safeParse(req.query);
  if (!input.success) { res.status(400).json({ error: "Invalid chat history request" }); return; }
  const scope = sharedCustomerScope(req.authorizedTenantId!, req.dbUser!.id);
  const history = await db.select().from(supportThreads).where(scope)
    .orderBy(desc(ne(supportThreads.state, "closed")), desc(supportThreads.updatedAt), desc(supportThreads.id)).limit(50);
  const [selected] = input.data.threadId ? await db.select().from(supportThreads)
    .where(and(scope, eq(supportThreads.id, input.data.threadId))).limit(1) : history;
  if (input.data.threadId && !selected) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.json({ thread: selected ? chatView(selected) : null, messages: selected ? await transcript(selected.id) : [],
    history: history.map(thread => chatView(thread)) });
});

router.post(prefix + "/customer/shared", writeLimiter, async (req, res) => {
  if (!empty.safeParse(req.body).success) { res.status(400).json({ error: "Invalid chat context" }); return; }
  const tenantId = req.authorizedTenantId!;
  const customerId = req.dbUser!.id;
  const scope = sharedCustomerScope(tenantId, customerId);
  const thread = await db.transaction(async tx => {
    // Serialize first-message activation across both surfaces/tabs.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`zappy-customer-shared:${tenantId}:${customerId}`}, 0))`);
    const active = () => tx.select().from(supportThreads)
      .where(and(scope, ne(supportThreads.state, "closed")))
      .orderBy(desc(supportThreads.updatedAt), desc(supportThreads.id)).limit(1);
    const [existing] = await active();
    if (existing) return existing;
    await tx.insert(supportThreads).values({ tenantId, customerId, subject: "general", contextKey: "general" }).onConflictDoNothing();
    return (await active())[0];
  });
  if (!thread) { res.status(409).json({ error: "Chat changed. Refresh and try again." }); return; }
  res.json({ thread: chatView(thread) });
});

router.get(prefix + "/customer", async (req, res) => {
  const input = contextSchema.safeParse(req.query);
  if (!input.success) { res.status(400).json({ error: "Invalid chat context" }); return; }
  const { subject } = input.data;
  const orderId = subject === "order" ? input.data.orderId : null;
  const [thread] = await db.select().from(supportThreads).where(and(
    eq(supportThreads.tenantId, req.authorizedTenantId!), eq(supportThreads.customerId, req.dbUser!.id),
    eq(supportThreads.contextKey, orderId === null ? subject : `order:${orderId}`),
  )).orderBy(desc(ne(supportThreads.state, "closed")), desc(supportThreads.updatedAt)).limit(1);
  res.json({ thread: thread ? chatView(thread) : null, messages: thread ? await transcript(thread.id) : [] });
});

router.post(prefix + "/customer", writeLimiter, async (req, res) => {
  const input = contextSchema.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: "Invalid chat context" }); return; }
  const tenantId = req.authorizedTenantId!;
  const customerId = req.dbUser!.id;
  const { subject } = input.data;
  const orderId = subject === "order" ? input.data.orderId : null;
  if (orderId !== null && !(await scopedOrder(tenantId, customerId, orderId)).length) {
    res.status(404).json({ error: "Order unavailable" }); return;
  }
  const contextKey = orderId === null ? subject : `order:${orderId}`;
  await db.insert(supportThreads).values({ tenantId, customerId, orderId, subject, contextKey }).onConflictDoNothing();
  const [thread] = await db.select().from(supportThreads).where(and(
    eq(supportThreads.tenantId, tenantId), eq(supportThreads.customerId, customerId),
    eq(supportThreads.contextKey, contextKey), ne(supportThreads.state, "closed"),
  )).limit(1);
  if (!thread) { res.status(409).json({ error: "Chat changed. Refresh and try again." }); return; }
  res.json({ thread: chatView(thread) });
});

router.post(prefix + "/customer/:id/handoff", writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  if (!id.success || !empty.safeParse(req.body).success) { res.status(400).json({ error: "Invalid handoff" }); return; }
  const scope = ownedThread(req.authorizedTenantId!, req.dbUser!.id, id.data);
  const [row] = await db.transaction(async tx => {
    const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
    if (thread?.state === "assistant") { await queueEscalation(tx, thread, "customer_requested_human"); await auditTransition(tx, req, "SUPPORT_CHAT_ESCALATED", thread, { reason: "customer_requested_human" }); }
    return tx.select().from(supportThreads).where(scope);
  });
  if (!row) { res.status(404).json({ error: "Chat unavailable" }); return; }
  if (row.state === "closed") { res.status(409).json({ error: "Chat is resolved" }); return; }
  res.json({ thread: chatView(row) });
});

router.post(prefix + "/customer/:id/messages", writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  const input = messageSchema.safeParse(req.body);
  if (!id.success || !input.success) { res.status(400).json({ error: "Invalid message" }); return; }
  const tenantId = req.authorizedTenantId!;
  const customerId = req.dbUser!.id;
  const scope = ownedThread(tenantId, customerId, id.data);

  const saved = await db.transaction(async tx => {
    const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
    if (!thread || thread.state === "closed") return null;
    const [message] = await tx.insert(supportMessages).values({ ...input.data, threadId: thread.id, sender: "customer" })
      .onConflictDoNothing().returning({ id: supportMessages.id });
    if (message) await tx.update(supportThreads).set({ updatedAt: new Date() }).where(scope);
    return { thread, message };
  });
  if (!saved) { res.status(404).json({ error: "Chat unavailable" }); return; }

  if (saved.message && saved.thread.state === "assistant") {
    const history = await transcript(saved.thread.id);
    const [order] = saved.thread.orderId === null ? [] : await scopedOrder(tenantId, customerId, saved.thread.orderId);
    const programmed=await programmedAnswer(tenantId,input.data.body);
    let answer: string | undefined=programmed?.handoff?"NEEDS_CSR":programmed?.answer;
    if(!programmed)try {
      const result = await postChatCompletion({
        max_tokens: 280,
        messages: [
          { role: "system", content: "You are Zappy, MyOrder customer support. Answer briefly from verified context only. You cannot change a cart, order, account or payment. Never request credentials or payment details. In customer-visible wording always spell out Customer Service Representative, never the abbreviation CSR. Output exactly NEEDS_CSR when the customer asks for staff, the answer needs facts you lack, or the customer reports a dispute. Do not guess. " +
            (order ? `Verified order status: ${order.status}. Verified payment status: ${order.paymentStatus}.` : "There is no verified order attached.") +
            "\n" + await knowledgePrompt(tenantId, input.data.body, undefined, true) },
          ...history.slice(-8).filter(message => message.sender !== "staff")
            .map(message => ({ role: message.sender === "customer" ? "user" : "assistant", content: message.body })),
        ],
      });
      const parsed = completionSchema.safeParse(result);
      answer = parsed.success ? parsed.data.choices[0].message.content.trim().slice(0, 2000) : undefined;
    } catch {
      logger.warn({ event: "zappy_support_provider_unavailable" });
    }

    const messageId = saved.message.id;
    await db.transaction(async tx => {
      const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
      if (thread?.state !== "assistant") return;
      const [latest] = await tx.select({ id: supportMessages.id }).from(supportMessages)
        .where(eq(supportMessages.threadId, thread.id)).orderBy(desc(supportMessages.id)).limit(1);
      if (latest?.id !== messageId) return;
      if (!answer || /NEEDS_CSR/i.test(answer)) {
        await queueEscalation(tx, thread, !answer ? "adi_unavailable" : programmed?.handoff ? "customer_requested_human" : "ai_requires_human_authorization");
        await auditTransition(tx, req, "SUPPORT_CHAT_ESCALATED", thread, { reason: !answer ? "adi_unavailable" : programmed?.handoff ? "customer_requested_human" : "ai_requires_human_authorization" });
      } else {
        await tx.insert(supportMessages).values({ threadId: thread.id, requestId: randomUUID(), sender: "assistant", body: answer.replace(/\bCSR\b/gi,"Customer Service Representative") });
      }
    });
  }

  const [thread] = await db.select().from(supportThreads).where(scope);
  if (!thread) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.json({ thread: chatView(thread), messages: await transcript(thread.id) });
});

// Fetch-streamed SSE keeps the response private to the authenticated customer.
// Every generated chunk is provisional: it is persisted only after the final
// row-lock recheck, so a CSR claim or customer handoff suppresses late AI text.
router.post(prefix + "/customer/:id/messages/stream", writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id); const input = messageSchema.safeParse(req.body);
  if (!id.success || !input.success) { res.status(400).json({ error: "Invalid message" }); return; }
  const tenantId = req.authorizedTenantId!; const customerId = req.dbUser!.id; const scope = ownedThread(tenantId, customerId, id.data);
  const saved = await db.transaction(async tx => {
    const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
    if (!thread || thread.state === "closed") return null;
    const [message] = await tx.insert(supportMessages).values({ ...input.data, threadId: thread.id, sender: "customer" }).onConflictDoNothing().returning({ id: supportMessages.id });
    if (message) await tx.update(supportThreads).set({ updatedAt: new Date() }).where(scope);
    return { thread, message };
  });
  if (!saved) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" }); res.flushHeaders();
  const emit = (event: string, value: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  const controller = new AbortController(); res.on("close", () => controller.abort());
  let answer = "";
  let completed = false;
  if (saved.message && saved.thread.state === "assistant") {
    const programmed=await programmedAnswer(tenantId,input.data.body);
    if(programmed){answer=programmed.handoff?"NEEDS_CSR":programmed.answer;completed=true;}
    else try {
      const history = await transcript(saved.thread.id); const [order] = saved.thread.orderId === null ? [] : await scopedOrder(tenantId, customerId, saved.thread.orderId);
      for await (const chunk of streamChatCompletion({ max_tokens: 280, messages: [
        { role: "system", content: "You are Zappy, MyOrder customer support. Answer briefly from verified context only. You cannot change a cart, order, account or payment. Never request credentials or payment details. In customer-visible wording always spell out Customer Service Representative, never the abbreviation CSR. Output exactly NEEDS_CSR when the customer asks for staff, the answer needs facts you lack, or the customer reports a dispute. Do not guess. " + (order ? `Verified order status: ${order.status}. Verified payment status: ${order.paymentStatus}.` : "There is no verified order attached.") + "\n" + await knowledgePrompt(tenantId, input.data.body, undefined, true) },
        ...history.slice(-8).filter(message => message.sender !== "staff").map(message => ({ role: message.sender === "customer" ? "user" : "assistant", content: message.body })),
      ] }, controller.signal)) {
        // A handoff/claim may happen while the provider is still generating.
        // Lock the current row before emitting and suppress stale chunks.
        const current = await db.transaction(async tx => {
          const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
          if (thread?.state !== "assistant" || controller.signal.aborted) return false;
          const [latest] = await tx.select({ id: supportMessages.id }).from(supportMessages).where(eq(supportMessages.threadId, thread.id)).orderBy(desc(supportMessages.id)).limit(1);
          if (latest?.id !== saved.message!.id) return false;
          const bounded = chunk.slice(0, Math.max(0, 2000 - answer.length));
          answer += bounded;
          // Buffer provisional chunks; only the accepted transcript is customer-visible.
          return true;
        });
        if (!current) { controller.abort(); break; }
      }
      completed = !controller.signal.aborted;
    } catch { logger.warn({ event: "zappy_support_stream_unavailable" }); }
    if (!completed) answer = "";
    await db.transaction(async tx => {
      const [thread] = await tx.select().from(supportThreads).where(scope).for("update"); if (thread?.state !== "assistant") return;
      const [latest] = await tx.select({ id: supportMessages.id }).from(supportMessages).where(eq(supportMessages.threadId, thread.id)).orderBy(desc(supportMessages.id)).limit(1);
      if (latest?.id !== saved.message!.id) return;
      if (!answer || /NEEDS_CSR/i.test(answer)) { await queueEscalation(tx, thread, !answer ? "adi_unavailable" : programmed?.handoff ? "customer_requested_human" : "ai_requires_human_authorization"); await auditTransition(tx, req, "SUPPORT_CHAT_ESCALATED", thread, { reason: !answer ? "adi_unavailable" : programmed?.handoff ? "customer_requested_human" : "ai_requires_human_authorization" }); }
      else {
        const safeAnswer=answer.replace(/\bCSR\b/gi,"Customer Service Representative");
        await tx.insert(supportMessages).values({threadId:thread.id,requestId:randomUUID(),sender:"assistant",body:safeAnswer});
        // Emit only the accepted complete answer, not a provisional model token
        // that might contain a fragmented staff acronym or control sentinel.
        if(!controller.signal.aborted)emit("token",{content:safeAnswer});
      }
    });
  }
  if (!res.destroyed && !res.writableEnded) { const [thread] = await db.select().from(supportThreads).where(scope); emit("conversation", thread ? { thread: chatView(thread), messages: await transcript(thread.id) } : { thread: null, messages: [] }); res.end(); }
});

router.get(prefix + "/staff", staffAccess, async (req, res) => {
  if (!empty.safeParse(req.query).success) { res.status(400).json({ error: "Invalid inbox request" }); return; }
  const tenantId = req.authorizedTenantId!;
  const staffId = req.dbUser!.id;
  const threads = await db.select().from(supportThreads).where(and(eq(supportThreads.tenantId, tenantId), or(
    or(eq(supportThreads.state, "assistant"), eq(supportThreads.state, "queued")),
    and(eq(supportThreads.state, "claimed"), eq(supportThreads.claimantId, staffId)),
  ))).orderBy(asc(supportThreads.updatedAt), asc(supportThreads.id)).limit(100);
  res.json({ threads: threads.map(thread => chatView(thread, false)) });
});

router.get(prefix + "/staff/:id", staffAccess, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  if (!id.success) { res.status(400).json({ error: "Invalid chat" }); return; }
  const [thread] = await db.select().from(supportThreads).where(and(
    eq(supportThreads.tenantId, req.authorizedTenantId!), eq(supportThreads.id, id.data),
    eq(supportThreads.claimantId, req.dbUser!.id), eq(supportThreads.state, "claimed"),
  ));
  if (!thread) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.json({ thread: chatView(thread, false), messages: await transcript(thread.id) });
});

router.post(prefix + "/staff/:id/claim", staffAccess, writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  if (!id.success || !empty.safeParse(req.body).success) { res.status(400).json({ error: "Invalid claim" }); return; }
  const staffId = req.dbUser!.id;
  const [thread] = await db.transaction(async tx => {
    const [activeShift] = await tx.select({ id: labTechShiftsTable.id }).from(labTechShiftsTable).where(and(eq(labTechShiftsTable.tenantId, req.authorizedTenantId!), eq(labTechShiftsTable.techId, staffId), eq(labTechShiftsTable.status, "active"), sql`${labTechShiftsTable.clockedOutAt} IS NULL`, sql`${labTechShiftsTable.boxAssignmentId} IN ('sales-box-1','sales-box-2')`)).limit(1).for("update");
    if (!activeShift) return [];
    const rows = await tx.update(supportThreads).set({ state: "claimed", claimantId: staffId, updatedAt: new Date() }).where(and(eq(supportThreads.tenantId, req.authorizedTenantId!), eq(supportThreads.id, id.data), or(eq(supportThreads.state, "assistant"), eq(supportThreads.state, "queued"), and(eq(supportThreads.state, "claimed"), eq(supportThreads.claimantId, staffId))))).returning();
    if (rows[0]) { await cancelEscalation(tx, rows[0].id); await auditTransition(tx, req, "SUPPORT_CHAT_CSR_CLAIMED", rows[0], { shiftId: activeShift.id }); }
    return rows;
  });
  if (!thread) { res.status(409).json({ error: "Chat is no longer available to claim" }); return; }
  res.json({ thread: chatView(thread, false) });
});

router.post(prefix + "/staff/:id/messages", staffAccess, writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  const input = messageSchema.safeParse(req.body);
  if (!id.success || !input.success) { res.status(400).json({ error: "Invalid message" }); return; }
  const scope = and(eq(supportThreads.tenantId, req.authorizedTenantId!), eq(supportThreads.id, id.data),
    eq(supportThreads.claimantId, req.dbUser!.id), eq(supportThreads.state, "claimed"));
  const saved = await db.transaction(async tx => {
    const [thread] = await tx.select().from(supportThreads).where(scope).for("update");
    if (!thread) return false;
    const [message] = await tx.insert(supportMessages).values({ ...input.data, threadId: thread.id, sender: "staff" })
      .onConflictDoNothing().returning({ id: supportMessages.id });
    if (message) await tx.update(supportThreads).set({ updatedAt: new Date() }).where(scope);
    return true;
  });
  if (!saved) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.json({ messages: await transcript(id.data) });
});

// A CSR deliberately types reusable, anonymized FAQ content after replying.
router.post(prefix + "/staff/:id/teach", staffAccess, writeLimiter, async (req, res) => {
  const id=threadIdSchema.safeParse(req.params.id);
  const input=knowledgeInput.safeParse(req.body);
  if(!id.success||!input.success){res.status(400).json({error:"Enter generic Q&A without personal data, order identifiers or payment details."});return;}
  const tenantId=req.authorizedTenantId!;
  const staffId=req.dbUser!.id;
  const [thread]=await db.select({id:supportThreads.id}).from(supportThreads).where(and(
    eq(supportThreads.tenantId,tenantId),eq(supportThreads.id,id.data),eq(supportThreads.claimantId,staffId),eq(supportThreads.state,"claimed"),
    sql`EXISTS (SELECT 1 FROM support_messages WHERE thread_id=${supportThreads.id} AND sender='staff')`,
  )).limit(1);
  if(!thread){res.status(404).json({error:"Claim a conversation and send a staff reply first."});return;}
  // Store only manually entered generalized FAQ; never copy a thread or its IDs.
  const entry=await createKnowledge(tenantId,staffId,"csr",input.data);
  res.status(201).json({entry:{entryId:entry.entryId,status:entry.status}});
});

router.post(prefix + "/staff/:id/:action", staffAccess, writeLimiter, async (req, res) => {
  const id = threadIdSchema.safeParse(req.params.id);
  const { action } = req.params;
  if (!id.success || !empty.safeParse(req.body).success || (action !== "close" && action !== "release")) {
    res.status(400).json({ error: "Invalid chat action" }); return;
  }
  const state = action === "close" ? "closed" : "assistant";
  const [thread] = await db.transaction(async tx => {
    const rows = await tx.update(supportThreads).set({ state, claimantId: null, ...(state === "assistant" ? { escalationReason: null } : {}), updatedAt: new Date() }).where(and(eq(supportThreads.tenantId, req.authorizedTenantId!), eq(supportThreads.id, id.data), eq(supportThreads.claimantId, req.dbUser!.id), eq(supportThreads.state, "claimed"))).returning();
    if (rows[0]) { await cancelEscalation(tx, rows[0].id); await auditTransition(tx, req, state === "closed" ? "SUPPORT_CHAT_RESOLVED" : "SUPPORT_CHAT_RETURNED_TO_AI", rows[0]); }
    return rows;
  });
  if (!thread) { res.status(404).json({ error: "Chat unavailable" }); return; }
  res.json({ state });
});

const handleChatError: ErrorRequestHandler = (_error, _req, res, next) => {
  if (res.headersSent) { next(_error); return; }
  logger.error({ event: "support_chat_request_failed" });
  res.status(500).json({ error: "Chat is temporarily unavailable" });
};
router.use(prefix, handleChatError);

export default router;
