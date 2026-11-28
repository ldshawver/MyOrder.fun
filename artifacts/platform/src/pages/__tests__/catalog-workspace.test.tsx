// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import AdminEditCatalog from "../admin/edit-catalog";
import AdminInventory from "../admin/inventory";

const auth = vi.hoisted(() => ({ getToken: async () => "test-token" }));
vi.mock("@clerk/react", () => ({ useAuth: () => auth }));
vi.mock("@workspace/api-client-react", () => ({ useGetCurrentUser: () => ({ data: { role: "global_admin" } }) }));

it("shows one inventory row with location columns and distinguishes zero from missing stock", async () => {
  const locations = [{ id: 1, name: "Storefront" }, { id: 2, name: "Backstock" }];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(path === "/api/admin/inventory" ? {
    locations,
    items: [{
      id: 17, name: "Test product", category: "Test category", stockUnit: "each",
      inventoryStatus: "missing_balance", totalStock: null,
      locations: [{ locationId: 1, qty: 0, par: 2, hasBalance: true }, { locationId: 2, qty: null, hasBalance: false }],
    }],
  } : { sections: [], items: [], balances: [], notes: [] })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(AdminInventory)));
    const table = host.querySelector('table[aria-label="Test category inventory"]');
    expect(Array.from(table?.querySelectorAll("thead th") ?? [], cell => cell.textContent))
      .toEqual(["Item", "Storefront", "Backstock", "Total stock", "Actions"]);
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(1);
    const cells = table?.querySelectorAll("tbody td");
    expect(cells?.[0]?.textContent).toBe("0PAR 2");
    expect(cells?.[1]?.textContent).toBe("Not counted");
    expect(cells?.[3]?.textContent).toContain("Opening Count");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["SHARED", "SEPARATE_VARIANTS"] as const)("edits product details and %s location counts inline", async inventoryModel => {
  const shared = inventoryModel === "SHARED";
  const item = { id: 17, name: "Legacy name", alavontName: "Vendor product", customerSafeName: "Safe product",
    luciferCruzName: "Legacy alias", luciferCruzDescription: "Legacy description", category: "Test category",
    price: 10, isAvailable: true, lifecycleStatus: "customer_visible" };
  const writes: Record<string, unknown>[] = [];
  const countWrites: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/balance") && init?.method === "PUT") {
      countWrites.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ ok: true });
    }
    if (path === "/api/catalog/17" && init?.method === "PATCH") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json(item);
    }
    if (path.startsWith("/api/catalog?")) return Response.json({ items: [
      item, { ...item, id: 19, name: "Archived product", alavontName: "Archived product", lifecycleStatus: "archived" },
    ] });
    if (path === "/api/admin/catalogue/products") return Response.json({ products: [{
      id: 4, name: "Vendor product", inventoryModel, locationEvaluation: "COMBINED_LOCATIONS",
      options: [17, 18].map((catalogItemId, index) => ({
        id: index + 5, catalogItemId, label: `Variant ${index + 1}`, inventoryItemId: shared ? 34 : 34 + index, optionValues: {}, price: "10",
        active: true, isAvailable: true, inventoryStatus: "ready", consumptionQuantity: "1",
      })),
    }] });
    if (/inventory\/(34|35)\/locations$/.test(path)) return Response.json({ locations: [
      { locationId: 1, name: "Storefront", quantityOnHand: "0", hasBalance: true },
      { locationId: 2, name: "Backstock", quantityOnHand: "0", hasBalance: false },
    ] });
    return Response.json({ items: [] });
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client, children: createElement(AdminEditCatalog) })));
    await vi.waitFor(() => expect(host.querySelector("details > summary")?.textContent).toContain("Test category"));
    const section = host.querySelector<HTMLDetailsElement>("details")!;
    expect(section.open).toBe(false);
    await act(async () => section.querySelector("summary")!.click());
    expect(section.open).toBe(true);
    expect(section.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(section.textContent).not.toContain("Archived product");
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="Edit"]')!.click());
    const rowLabel = shared ? "Shared inventory pool #34" : "Variant 2";
    const storefrontLabel = shared ? "Storefront on hand" : `${rowLabel} at Storefront`;
    const backstockLabel = shared ? "Backstock on hand" : `${rowLabel} at Backstock`;
    await vi.waitFor(() => expect(host.querySelector(`input[aria-label="${storefrontLabel}"]`)).not.toBeNull());
    expect(host.querySelector('section[aria-label="Product details"]')?.textContent).toContain("Vendor Name");
    expect(host.querySelector('section[aria-label="Product details"]')?.textContent).toContain("Safe Name");
    expect(host.querySelector('section[aria-label="Product details"]')?.textContent).not.toContain("LC Display Name");
    expect(host.querySelector(`input[aria-label="${backstockLabel}"]`)?.getAttribute("placeholder")).toBe("Not counted");
    const matrix = host.querySelector('section[aria-label="Inventory by location"]');
    expect(matrix?.querySelectorAll("tbody tr")).toHaveLength(shared ? 1 : 2);
    expect(matrix?.textContent).toContain(rowLabel);
    expect(host.textContent).not.toContain("Inventory across all products and locations");
    const saveCount = matrix?.querySelector<HTMLButtonElement>(`button[aria-label="Save ${rowLabel} at Storefront"]`);
    await act(async () => saveCount!.click());
    expect(countWrites).toEqual([{
      path: `/api/admin/catalogue/inventory/${shared ? 34 : 35}/locations/1/balance`,
      body: { quantityOnHand: "0" },
    }]);
    const save = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save Changes");
    await act(async () => save!.click());
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ alavontName: "Vendor product", customerSafeName: "Safe product" });
    expect(writes[0]).not.toHaveProperty("luciferCruzName");
    expect(writes[0]).not.toHaveProperty("luciferCruzDescription");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
