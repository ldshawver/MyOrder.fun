import { getAuth } from "@clerk/express";
import type { RequestHandler } from "express";
import { logger } from "../lib/logger";

const HANDOFF_HEADER = "x-myorder-auth-handoff";

/**
 * Emits a fixed, presence-only account of the credential handoff for the
 * session probe. It intentionally never reads, copies, or logs credential
 * values. The browser marker is diagnostic only and is never authorization.
 */
export const authHandoffDiagnostics: RequestHandler = (req, res, next) => {
  if (req.method !== "GET" || req.path !== "/api/users/me") return next();

  const browserCredential = req.get(HANDOFF_HEADER) === "bearer-attached" ? "bearer_attached" : "not_declared";
  const originAuthorization = req.get("authorization") ? "present" : "absent";
  const originCookie = req.get("cookie") ? "present" : "absent";
  const clerkSelected = Boolean(getAuth(req)?.userId);

  res.on("finish", () => {
    const reason = browserCredential === "bearer_attached" && originAuthorization === "absent"
      ? "credential_dropped_in_transit"
      : clerkSelected
        ? "clerk_credential_selected"
        : browserCredential === "bearer_attached"
          ? "clerk_credential_not_selected"
          : "credential_missing_on_evaluated_request";
    logger.info({
      event: "auth_handoff_evaluated",
      route: "GET /api/users/me",
      browserCredential,
      originAuthorization,
      originCookie,
      clerkSelected: clerkSelected ? "yes" : "no",
      statusCode: res.statusCode,
      reason,
    });
  });
  next();
};
