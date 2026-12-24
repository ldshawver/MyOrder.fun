import { useAuth, useClerk } from "@clerk/react";
import { useEffect, useState, type ReactNode } from "react";

const signInUrl = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/sign-in`;

type SessionState = "checking" | "ready" | "warning" | "locked" | "unavailable";

export function StaffSessionGuard({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, sessionId, getToken } = useAuth();
  const { signOut } = useClerk();
  const [state, setState] = useState<SessionState>("checking");
  const [retry, setRetry] = useState(0);
  const [verifiedSessionId, setVerifiedSessionId] = useState<string | null>(null);
  const [continueSession, setContinueSession] = useState<(() => void) | null>(null);

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !sessionId) return;
    const controller = new AbortController();
    let expiresAt = 0;
    let lastTouch = -Infinity;
    let required = false;
    let locked = false;
    let pending = false;

    function signOutLockedSession() {
      locked = true;
      setState("locked");
      void signOut({ sessionId: sessionId ?? undefined, redirectUrl: signInUrl }).catch(() => {});
    }

    async function request(action?: "claim" | "activity") {
      if (locked || controller.signal.aborted || pending) return;
      pending = true;
      const startedAt = performance.now();
      try {
        const send = async () => {
          const token = await getToken({ skipCache: true });
          if (!token) throw new Error("Session unavailable");
          return fetch(`/api/staff-session${action ? `/${action}` : ""}`, {
          method: action ? "POST" : "GET",
          headers: { Authorization: `Bearer ${token}`, ...(action && { "Content-Type": "application/json" }) },
          body: action ? "{}" : undefined,
          cache: "no-store",
          signal: controller.signal,
          });
        };
        let res = await send();
        // Clerk may still be refreshing immediately after sign-in. The claim
        // is idempotent and remains behind the staff lock, so retry it once
        // with a freshly obtained credential before ending the Clerk session.
        if (action === "claim" && res.status === 401 && !controller.signal.aborted) res = await send();
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          signOutLockedSession();
          return;
        }
        if (!res.ok) throw new Error("Session verification failed");
        const result = await res.json() as { required: boolean; remainingMs?: number };
        if (controller.signal.aborted) return;
        required = result.required;
        expiresAt = startedAt + (result.remainingMs ?? 0);
        setVerifiedSessionId(sessionId ?? null);
        setState(required && expiresAt - performance.now() <= 60_000 ? "warning" : "ready");
      } catch {
        if (!controller.signal.aborted) setState("unavailable");
      } finally {
        pending = false;
      }
    }

    function handleActivity(event: Event) {
      const now = performance.now();
      if (!required || !event.isTrusted || expiresAt - now <= 60_000 || now - lastTouch < 30_000 || pending) return;
      lastTouch = now;
      void request("activity");
    }

    function continueVerifiedSession() { void request("activity"); }

    function refresh() {
      if (required && !locked) void request();
    }

    setState("checking");
    setContinueSession(() => () => void request("activity"));
    void request("claim");
    const poll = window.setInterval(refresh, 10_000);
    const countdown = window.setInterval(() => {
      if (!required || locked) return;
      const remaining = expiresAt - performance.now();
      if (remaining <= 0) {
        setState(previous => previous === "ready" || previous === "warning" ? "checking" : previous);
        void request();
      }
      else if (remaining <= 60_000) setState(previous => previous === "ready" ? "warning" : previous);
    }, 1000);

    window.addEventListener("pointerdown", handleActivity);
    window.addEventListener("keydown", handleActivity);
    window.addEventListener("focus", refresh);
    window.addEventListener("myorder:session-continued", continueVerifiedSession);
    return () => {
      controller.abort();
      window.clearInterval(poll);
      window.clearInterval(countdown);
      window.removeEventListener("pointerdown", handleActivity);
      window.removeEventListener("keydown", handleActivity);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("myorder:session-continued", continueVerifiedSession);
    };
  }, [isLoaded, isSignedIn, sessionId, getToken, signOut, retry]);

  if (!isLoaded || !isSignedIn) return children;
  if (state === "locked") return <main className="mx-auto max-w-md space-y-3 p-6">
    <p role="alert">Your session ended. Sign in again to continue. Any open shift stays open.</p>
    <button type="button" className="rounded border px-3 py-2" onClick={() => {
      void signOut({ sessionId: sessionId ?? undefined, redirectUrl: signInUrl }).catch(() => {});
    }}>Sign in again</button>
  </main>;
  if (state === "unavailable") return <button type="button" onClick={() => setRetry(value => value + 1)}>Retry session verification</button>;
  if (state === "checking" || verifiedSessionId !== sessionId) return <p role="status">Checking your session…</p>;
  return <>
    {state === "warning" && <div className="sticky top-0 z-50 flex items-center justify-center gap-3 bg-amber-100 p-3 text-amber-950" role="alert">
      <span>You’ll be signed out in under a minute. Your shift will stay open.</span>
      <button type="button" className="rounded border border-current px-2 py-1" onClick={() => continueSession?.()}>Stay signed in</button>
    </div>}
    {children}
  </>;
}
