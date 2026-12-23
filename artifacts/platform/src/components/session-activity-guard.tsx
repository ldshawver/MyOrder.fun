import { useAuth, useClerk } from "@clerk/react";
import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertDialog, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const IDLE_MS = 15 * 60_000;
const WARNING_MS = 60_000;
const CHECK_MS = 60_000;
const REQUEST_MS = 10_000;
const base = import.meta.env.BASE_URL.replace(/\/$/, "");
type State = "checking" | "ready" | "warning" | "unavailable" | "reauthentication_required" | "ended";

/** Browser inactivity UX; the API and Clerk remain the authentication authority. */
export function SessionActivityGuard({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, sessionId, getToken } = useAuth();
  const { signOut } = useClerk();
  const cache = useQueryClient();
  const [state, setState] = useState<State>("checking");
  const [seconds, setSeconds] = useState(60);
  const [verifiedId, setVerifiedId] = useState<string | null>(null);
  const [actions, setActions] = useState<{ stay: () => void; leave: () => void; retry: () => void }>();

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !sessionId) return;
    let disposed = false;
    let ended = false;
    let reauthenticationRequired = false;
    let pending = false;
    let warning = false;
    let lastCheck = 0;
    let activeController: AbortController | undefined;
    // localStorage + the storage event share one session's activity across
    // tabs. sessionStorage would let an idle tab end a session still active
    // elsewhere.
    const key = `myorder:last-activity:${sessionId}`;
    let lastActivity = Date.now();
    try {
      const saved = Number(localStorage.getItem(key));
      if (Number.isFinite(saved) && saved > 0 && saved <= lastActivity) lastActivity = saved;
    } catch { /* Storage is optional; authentication never depends on it. */ }
    function remember() {
      try { localStorage.setItem(key, String(lastActivity)); } catch { /* Use in-memory deadline. */ }
    }
    function refreshSharedActivity(value?: string | null) {
      try {
        const shared = Number(value ?? localStorage.getItem(key));
        if (!Number.isFinite(shared) || shared <= lastActivity || shared > Date.now()) return;
        lastActivity = shared;
        warning = false;
        setState(previous => previous === "ended" || previous === "unavailable" ? previous : "ready");
      } catch { /* Storage is optional; authentication never depends on it. */ }
    }
    remember();

    function leave() {
      if (disposed) return;
      ended = true;
      activeController?.abort();
      setState("ended");
      cache.clear();
      // Keep the screen locked even if the network cannot revoke the session yet.
      void signOut({ sessionId: sessionId ?? undefined, redirectUrl: `${base}/sign-in` }).catch(() => {});
    }

    async function check(extend = false) {
      if (disposed || ended || pending) return;
      reauthenticationRequired = false;
      refreshSharedActivity();
      if (Date.now() - lastActivity >= IDLE_MS) { leave(); return; }
      pending = true;
      lastCheck = Date.now();
      const controller = new AbortController();
      activeController = controller;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("Session check timeout")); }, REQUEST_MS);
        });
        const verify = async () => {
          const token = await getToken({ skipCache: true });
          if (disposed || ended || controller.signal.aborted || !token) return null;
          return fetch(`${base}/api/users/me`, {
            headers: {
              Authorization: `Bearer ${token}`,
              // Presence-only diagnostic marker; neither the token nor any
              // cookie is copied into application logs.
              "X-MyOrder-Auth-Handoff": "bearer-attached",
            },
            cache: "no-store",
            signal: controller.signal,
          });
        };
        let response = await Promise.race([timeout, verify()]);
        // A session may have just been initialized or refreshed. Obtain one
        // fresh credential and retry once before treating the API's 401 as a
        // reauthentication requirement. Do not replay callers' failed APIs.
        if (!response || response.status === 401) response = await verify();
        if (disposed || ended) return;
        if (!response) {
          reauthenticationRequired = true;
          setState("reauthentication_required");
          return;
        }
        if (response.status === 401) {
          reauthenticationRequired = true;
          setState("reauthentication_required");
          return;
        }
        // An approval/permission error is distinct from an expired session.
        if (!response.ok && response.status !== 403) throw new Error("Session verification unavailable");
        if (Date.now() - lastActivity >= IDLE_MS) { leave(); return; }
        lastCheck = Date.now();
        if (extend) {
          lastActivity = Date.now(); warning = false; remember();
          window.dispatchEvent(new Event("myorder:session-continued"));
        }
        setVerifiedId(sessionId ?? null);
        warning = Date.now() - lastActivity >= IDLE_MS - WARNING_MS;
        setState(warning ? "warning" : "ready");
      } catch {
        if (!disposed && !ended) setState("unavailable");
      } finally {
        if (timer) clearTimeout(timer);
        pending = false;
      }
    }
    function activity(event: Event) {
      if (ended || warning || !event.isTrusted) return;
      if (Date.now() - lastActivity >= IDLE_MS) { leave(); return; }
      lastActivity = Date.now();
      remember();
    }
    function tick() {
      if (disposed || ended || reauthenticationRequired) return;
      refreshSharedActivity();
      const remaining = IDLE_MS - (Date.now() - lastActivity);
      if (remaining <= 0) { leave(); return; }
      if (remaining <= WARNING_MS) {
        warning = true;
        setSeconds(Math.ceil(remaining / 1000));
        setState(previous => previous === "ready" ? "warning" : previous);
      }
      if (Date.now() - lastCheck >= CHECK_MS && document.visibilityState !== "hidden") void check();
    }
    function receiveSharedActivity(event: StorageEvent) {
      if (event.key === key && event.storageArea === localStorage) refreshSharedActivity(event.newValue);
    }
    function resume() { tick(); if (document.visibilityState !== "hidden") void check(); }
    setState("checking");
    setActions({ stay: () => void check(true), leave, retry: () => void check() });
    void check();
    const timer = window.setInterval(tick, 1000);
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    window.addEventListener("focus", resume);
    window.addEventListener("storage", receiveSharedActivity);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("myorder:authentication-required", resume);
    return () => {
      disposed = true;
      activeController?.abort();
      clearInterval(timer);
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
      window.removeEventListener("focus", resume);
      window.removeEventListener("storage", receiveSharedActivity);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("myorder:authentication-required", resume);
    };
  }, [isLoaded, isSignedIn, sessionId, getToken, signOut, cache]);

  const unexpectedlySignedOut = isLoaded && !isSignedIn && verifiedId !== null;
  const ended = state === "ended" || unexpectedlySignedOut;
  const reauthentication = state === "reauthentication_required";
  if (!isLoaded || (!isSignedIn && !unexpectedlySignedOut)) return children;
  const blocked = ended || reauthentication || state === "checking" || state === "unavailable" || verifiedId !== sessionId;
  return <>
    {!blocked && children}
    {state === "checking" && !ended && <p role="status">Checking your session…</p>}
    <AlertDialog open={ended || reauthentication || state === "warning" || state === "unavailable"}>
      <AlertDialogContent>
        <AlertDialogTitle>{ended || reauthentication ? "Please sign in again" : state === "unavailable" ? "Unable to verify your session" : "Do you need more time?"}</AlertDialogTitle>
        <AlertDialogDescription>
          {ended ? "Your session has ended. Sign in again to continue." : reauthentication ? "We could not verify your sign-in after refreshing it. Please sign in again to continue." : state === "unavailable"
            ? "We could not check your sign-in. Check your connection and try again."
            : `You’ve been inactive. You’ll be signed out in ${seconds} seconds unless you choose to stay signed in.`}
        </AlertDialogDescription>
        <AlertDialogFooter>
          {ended || reauthentication ? <>
            {reauthentication && <button type="button" onClick={() => actions?.retry()}>Retry verification</button>}
            <button type="button" onClick={() => {
            if (isSignedIn) actions?.leave();
            else window.location.replace(`${base}/sign-in`);
          }}>Sign in again</button>
          </> : <>
            <button type="button" onClick={() => actions?.leave()}>Sign out</button>
            <button type="button" onClick={() => state === "unavailable" ? actions?.retry() : actions?.stay()}>
              {state === "unavailable" ? "Retry verification" : "Yes, stay signed in"}
            </button>
          </>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
