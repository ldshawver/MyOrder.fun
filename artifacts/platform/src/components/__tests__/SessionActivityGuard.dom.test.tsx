// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, sessionId: "test-session", getToken: vi.fn() },
  signOut: vi.fn(), cache: { clear: vi.fn() },
}));
vi.mock("@clerk/react", () => ({ useAuth: () => mocks.auth, useClerk: () => ({ signOut: mocks.signOut }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => mocks.cache }));
// Keep the tests focused on session behavior; the shared Radix dialog owns focus trapping.
vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div role="alertdialog">{children}</div> : null,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));
import { SessionActivityGuard } from "../session-activity-guard";
import { StaffSessionGuard } from "../staff-session-guard";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root, host: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;
async function render() { await act(async () => root.render(<SessionActivityGuard><div>Private screen</div></SessionActivityGuard>)); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-14T20:00:00Z"));
  sessionStorage.clear(); localStorage.clear(); vi.clearAllMocks();
  Object.assign(mocks.auth, { isLoaded: true, isSignedIn: true, sessionId: "test-session" });
  mocks.auth.getToken.mockResolvedValue("synthetic-token"); mocks.signOut.mockResolvedValue(undefined);
  fetchMock = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("session activity guard", () => {
  it("checks a fresh token and server authentication before showing private content", async () => {
    await render(); expect(host.textContent).toContain("Private screen");
    expect(mocks.auth.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(fetchMock).toHaveBeenCalledWith("/api/users/me", expect.objectContaining({ cache: "no-store" }));
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ "X-MyOrder-Auth-Handoff": "bearer-attached" }) });
  });
  it("warns, then signs out without a response even while background checks succeed", async () => {
    await render(); await advance(14 * 60_000);
    expect(host.textContent).toContain("Do you need more time?");
    await advance(60_000);
    expect(mocks.signOut).toHaveBeenCalledTimes(1); expect(mocks.cache.clear).toHaveBeenCalled();
    expect(host.textContent).not.toContain("Private screen");
  });
  it("revalidates before extending and notifies the existing staff guard", async () => {
    const continued = vi.fn(); window.addEventListener("myorder:session-continued", continued);
    try {
      await render(); await advance(14 * 60_000); await click("Yes, stay signed in");
      expect(continued).toHaveBeenCalledTimes(1); await advance(60_000);
      expect(mocks.signOut).not.toHaveBeenCalled(); expect(host.textContent).toContain("Private screen");
    } finally { window.removeEventListener("myorder:session-continued", continued); }
  });
  it("signs out when No / Sign out is selected", async () => {
    await render(); await advance(14 * 60_000); await click("Sign out");
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
  it("retries one fresh credential before prompting for reauthentication", async () => {
    await render(); await advance(14 * 60_000);
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    const previous = fetchMock.mock.calls.length;
    await click("Yes, stay signed in");
    expect(host.textContent).toContain("Please sign in again");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(previous + 2);
  });
  it("prompts without revoking when the fresh credential is unavailable", async () => {
    mocks.auth.getToken.mockResolvedValue(null); await render();
    expect(fetchMock).not.toHaveBeenCalled(); expect(mocks.signOut).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Please sign in again");
  });
  it("treats network failures as unavailable, limits retries, and offers recovery", async () => {
    fetchMock.mockRejectedValue(new Error("offline")); await render();
    expect(host.textContent).toContain("Unable to verify your session");
    await advance(10_000); expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.signOut).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => new Response("{}")); await click("Retry verification");
    expect(host.textContent).toContain("Private screen");
  });
  it("bounds a hung token lookup", async () => {
    mocks.auth.getToken.mockReturnValue(new Promise(() => {})); await render(); await advance(10_000);
    expect(host.textContent).toContain("Unable to verify your session"); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not interpret account permission errors as expired authentication", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 403 })); await render();
    expect(mocks.signOut).not.toHaveBeenCalled(); expect(host.textContent).toContain("Private screen");
  });
  it("keeps the screen locked if sign-out fails", async () => {
    mocks.signOut.mockRejectedValue(new Error("offline")); mocks.auth.getToken.mockResolvedValue(null);
    await render(); expect(host.textContent).not.toContain("Private screen");
    expect(host.textContent).toContain("Please sign in again");
  });
  it("detects expiration while the page was suspended", async () => {
    await render(); vi.setSystemTime(Date.now() + 16 * 60_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
  it("shows a sign-in message if Clerk loses the active session", async () => {
    await render(); mocks.auth.isSignedIn = false; await render();
    expect(host.textContent).toContain("Please sign in again"); expect(host.textContent).not.toContain("Private screen");
  });
  it("checks authentication immediately after an API reports 401 without replaying it", async () => {
    await render(); const previous = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    await act(async () => window.dispatchEvent(new Event("myorder:authentication-required")));
    expect(fetchMock).toHaveBeenCalledTimes(previous + 2);
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Please sign in again");
  });
  it("does not count synthetic activity as human input or dismiss the warning", async () => {
    await render(); await advance(14 * 60_000);
    await act(async () => window.dispatchEvent(new Event("pointerdown")));
    await advance(60_000); expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
  it("broadcasts unauthorized API responses and preserves the original failure", async () => {
    const { customFetch } = await import("../../../../../lib/api-client-react/src/custom-fetch");
    const expired = vi.fn(); window.addEventListener("myorder:authentication-required", expired);
    try {
      fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
      await expect(customFetch("/api/example")).rejects.toMatchObject({ status: 401 });
      expect(expired).toHaveBeenCalledTimes(1); expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { window.removeEventListener("myorder:authentication-required", expired); }
  });
  it("does not reset inactivity by reloading the same session", async () => {
    localStorage.setItem("myorder:last-activity:test-session", String(Date.now() - 16 * 60_000));
    await render(); expect(mocks.signOut).toHaveBeenCalledTimes(1); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("uses recent activity from another tab before an idle tab can end the shared session", async () => {
    await render(); await advance(14 * 60_000);
    expect(host.textContent).toContain("Do you need more time?");
    const key = "myorder:last-activity:test-session";
    const value = String(Date.now());
    localStorage.setItem(key, value);
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key, newValue: value, storageArea: localStorage })));
    expect(host.textContent).toContain("Private screen");
    await advance(60_000);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});

describe("combined production session gates", () => {
  async function renderBoth() {
    await act(async () => root.render(
      <StaffSessionGuard><SessionActivityGuard><div>Private screen</div></SessionActivityGuard></StaffSessionGuard>
    ));
  }
  it("claims a staff session before reading the profile, preventing the 401 sign-out loop", async () => {
    let claimed = false;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/staff-session/claim") {
        claimed = true;
        return new Response(JSON.stringify({ required: true, remainingMs: 900_000 }), { status: 200 });
      }
      if (url === "/api/users/me") return new Response("{}", { status: claimed ? 200 : 401 });
      throw new Error("Unexpected request");
    });
    await renderBoth();
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(["/api/staff-session/claim", "/api/users/me"]);
    expect(host.textContent).toContain("Private screen");
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
  it("retries the initial staff claim with a fresh credential before reading the profile", async () => {
    let claims = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/staff-session/claim") {
        claims += 1;
        return new Response("{}", { status: claims === 1 ? 401 : 200 });
      }
      if (url === "/api/users/me") return new Response("{}", { status: 200 });
      throw new Error("Unexpected request");
    });
    await renderBoth();
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(["/api/staff-session/claim", "/api/staff-session/claim", "/api/users/me"]);
    expect(mocks.auth.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(host.textContent).toContain("Private screen");
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
  it("retains authentication for an approved customer whose staff lock is not required", async () => {
    fetchMock.mockImplementation(async (url: string) => new Response(url === "/api/staff-session/claim"
      ? JSON.stringify({ required: false }) : "{}", { status: 200 }));
    await renderBoth();
    expect(host.textContent).toContain("Private screen");
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
  it("does not expose private content or request a profile after a denied staff claim", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 401 }));
    await renderBoth();
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual(["/api/staff-session/claim", "/api/staff-session/claim"]);
    expect(host.textContent).not.toContain("Private screen");
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
  });
});
