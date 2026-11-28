import { clerkClient, getAuth } from "@clerk/express";
import { db, pool, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import type { RequestHandler } from "express";
import { normalizeRole } from "./auth";

export type StaffSessionIdentity = { userId: string; sessionId: string };
type Deadline = { remainingMs: number };

const idleMs = 15 * 60 * 1000;
const freshMs = 2 * 60 * 1000;

export async function staffSessionDeadline(identity: StaffSessionIdentity, touch = false): Promise<Deadline | undefined> {
  const active = `WHERE clerk_user_id = $1 AND clerk_session_id = $2
    AND last_activity_at + $3::int * interval '1 millisecond' > clock_timestamp()`;
  const deadline = `GREATEST(0, FLOOR(EXTRACT(EPOCH FROM
    (last_activity_at + $3::int * interval '1 millisecond' - clock_timestamp())) * 1000))::int AS "remainingMs"`;
  const result = await pool.query<Deadline>(touch
    ? `UPDATE staff_active_sessions SET last_activity_at = clock_timestamp() ${active} RETURNING ${deadline}`
    : `SELECT ${deadline} FROM staff_active_sessions ${active}`,
  [identity.userId, identity.sessionId, idleMs]);
  return result.rows[0];
}

async function claim(identity: StaffSessionIdentity): Promise<Deadline | undefined> {
  const existing = await staffSessionDeadline(identity);
  if (existing) return existing;

  const session = await clerkClient.sessions.getSession(identity.sessionId);
  if (session.userId !== identity.userId || session.status !== "active") return;

  // Compare trusted creation times atomically. An expired or superseded session
  // cannot reclaim the account, including during the freshness window.
  await pool.query(`
    INSERT INTO staff_active_sessions (clerk_user_id, clerk_session_id, session_started_at)
    SELECT $1, $2, $3::timestamptz
    WHERE $3::timestamptz BETWEEN statement_timestamp() - $4::int * interval '1 millisecond'
                             AND statement_timestamp()
    ON CONFLICT (clerk_user_id) DO UPDATE
      SET clerk_session_id = EXCLUDED.clerk_session_id,
          session_started_at = EXCLUDED.session_started_at,
          last_activity_at = clock_timestamp()
    WHERE staff_active_sessions.session_started_at < EXCLUDED.session_started_at
  `, [identity.userId, identity.sessionId, new Date(session.createdAt), freshMs]);
  return staffSessionDeadline(identity);
}

export const staffSessionBoundary: RequestHandler = async (req, res, next) => {
  const endpoint = req.path === "/staff-session" || req.path === "/staff-session/activity"
    || req.path === "/staff-session/claim";
  if (process.env.STAFF_SESSION_LOCK_ENABLED !== "true") {
    if (endpoint) res.set("Cache-Control", "no-store").json({ required: false });
    else next();
    return;
  }

  const auth = getAuth(req);
  if (!auth?.userId) {
    if (endpoint) res.status(401).json({ code: "AUTHENTICATION_REQUIRED" });
    else next();
    return;
  }

  const [user] = await db.select({ role: usersTable.role }).from(usersTable).where(eq(usersTable.clerkId, auth.userId)).limit(1);
  if (!user || normalizeRole(user.role) === "user") {
    if (endpoint) res.set("Cache-Control", "no-store").json({ required: false });
    else next();
    return;
  }

  res.set("Cache-Control", "no-store");
  if (endpoint && req.method === "POST"
    && (!req.is("application/json") || !req.get("Authorization")?.startsWith("Bearer ")
      || req.get("Sec-Fetch-Site") === "cross-site"
      || !req.body || Object.keys(req.body).length > 0)) {
    res.status(400).json({ code: "INVALID_STAFF_SESSION_REQUEST" });
    return;
  }

  const identity = auth.sessionId ? { userId: auth.userId, sessionId: auth.sessionId } : null;
  let deadline: Deadline | undefined;
  if (identity) {
    if (req.method === "POST" && req.path === "/staff-session/claim") deadline = await claim(identity);
    else deadline = await staffSessionDeadline(identity, req.method === "POST" && req.path === "/staff-session/activity");
  }
  if (!deadline?.remainingMs) {
    res.status(401).json({ code: "STAFF_SESSION_LOCKED", error: "Sign in again to continue." });
    return;
  }
  if (endpoint) {
    res.json({ required: true, ...deadline });
    return;
  }
  res.locals.staffSessionIdentity = identity;
  next();
};
