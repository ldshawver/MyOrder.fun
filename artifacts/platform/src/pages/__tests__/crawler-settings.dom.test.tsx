// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CrawlerSettingsPage } from "../crawler-visibility";
import { canAccessCrawlerSettings } from "@/lib/routingPolicy";
const getToken = async () => "fixture";
vi.mock("@clerk/react", () => ({ useAuth: () => ({ getToken }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const tenant = { searchIndexingEnabled: false, searchFollowingEnabled: false, imageIndexingEnabled: false, searchPreviewsEnabled: false, aiTrainingCrawlingEnabled: false, aiSearchCrawlingEnabled: false, publicSitemapEnabled: false };
const global = { ...tenant, searchIndexingEnabled: true, deindexingEnabled: false, fullCrawlerRestrictionEnabled: false };
const ceiling = { ...tenant, searchIndexingEnabled: true };
const tenantPath = "/api/settings/crawler-visibility";
const globalPath = tenantPath + "/global";
async function mount(globalAdmin: boolean, tenantId?: number, failed = false) {
  const requests: { path: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (failed) return new Response(JSON.stringify({ error: "Denied" }), { status: 403 });
    if (path === globalPath) return new Response(JSON.stringify(method === "PATCH" ? { ...global, id: 1, updatedAt: "fixture" } : { settings: global, available: true, lastModified: null }));
    return new Response(JSON.stringify({ tenant, effective: tenant, permissionCeiling: ceiling, lastModified: null }));
  }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<CrawlerSettingsPage globalAdmin={globalAdmin} tenantId={tenantId} />));
  return { host, requests, close: async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); } };
}
function button(host: HTMLElement, label: string) {
  return [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
}
it("keeps tenant administrators tenant-scoped, permits valid opt-in, and disables blocked controls", async () => {
  const { host, requests, close } = await mount(false, 1);
  try {
    expect(host.querySelector('a[href="/admin/settings"]')?.textContent).toContain("Back to Admin Settings");
    const indexing = host.querySelector<HTMLButtonElement>('button[aria-label="Allow search engine indexing"]')!;
    const training = host.querySelector<HTMLButtonElement>('button[aria-label="Allow AI training crawlers"]')!;
    expect(indexing.disabled).toBe(false);
    expect(training.disabled).toBe(true);
    expect(host.querySelector('section[aria-label="Global crawler policy"]')).toBeNull();
    await act(async () => indexing.click());
    await act(async () => button(host, "Save storefront policy").click());
    expect(requests.find(r => r.method === "PATCH")).toMatchObject({ path: tenantPath, body: { ...tenant, searchIndexingEnabled: true } });
    expect(requests.every(r => r.path === tenantPath)).toBe(true);
  } finally { await close(); }
});
it("global administrator without a tenant can save global settings, never calls tenant API, and does not send row metadata on repeat save", async () => {
  const {host, requests, close} = await mount(true);
  try {
    expect(host.textContent).toContain("Storefront policy requires an assigned tenant");
    await act(async () => button(host, "Save global policy").click());
    await act(async () => button(host, "Save global policy").click());
    expect(requests.filter(r => r.method === "PATCH")).toEqual([
      { path: globalPath, method: "PATCH", body: global },
      { path: globalPath, method: "PATCH", body: global },
    ]);
    expect(requests.every(r => r.path === globalPath)).toBe(true);
  } finally { await close(); }
});
it("assigned global administrator sees both independent panels and failed reads disable writes", async () => {
  const { host, requests, close } = await mount(true, 1, true);
  try {
    expect(host.querySelector('section[aria-label="Global crawler policy"]')).not.toBeNull();
    expect(host.querySelector('section[aria-label="Storefront crawler visibility"]')).not.toBeNull();
    expect(button(host, "Save global policy").disabled).toBe(true);
    expect(button(host, "Save storefront policy").disabled).toBe(true);
    expect(new Set(requests.map(r => r.path))).toEqual(new Set([tenantPath, globalPath]));
    expect(requests.every(r => r.method === "GET")).toBe(true);
  } finally { await close(); }
});
it("preserves the exact existing crawler route role boundary", () => {
  for (const role of ["global_admin", "admin", "Tenant Admin"]) expect(canAccessCrawlerSettings(role)).toBe(true);
  for (const role of ["manager", "supervisor", "csr", "user", undefined]) expect(canAccessCrawlerSettings(role)).toBe(false);
});
